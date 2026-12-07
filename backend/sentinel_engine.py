import os
import re
import json
import time
import hashlib
import threading
import urllib.request
import urllib.parse
import urllib.error

try:
    import studio_engine
except ImportError:
    from backend import studio_engine


DEFAULT_SCALE_BUDGET_USD = 1.25  # Padrão TwoD = $1.00/dia -> acima disso é escalada
DEFAULT_SCALE_SPEND_USD = 3.00   # Gasto diário ou médio 3d considerado alto
DEFAULT_BRL_RATE = 5.50
DEFAULT_LOOKBACK_DAYS = 14
DEFAULT_CRON_INTERVAL_MIN = 15

ONEDRIVE_SENTINEL_REMOTE_PATH = ".twod_hub/sentinel_state.json"
MAX_INCIDENTS_STORED = 350
MAX_EVENTS_STORED = 500

SENTINEL_LOCK = threading.Lock()
SENTINEL_MEM = None
SENTINEL_SCAN_IN_FLIGHT = threading.Lock()

POLICY_CODE_LABELS_PT = {
    "CIRCUMVENTING_SYSTEMS": "Evasão de Sistemas (Cloaking / Texto ou Fluxo Suspeito)",
    "UNACCEPTABLE_BUSINESS_PRACTICES": "Práticas Comerciais Inaceitáveis (Promessa/Site)",
    "MISLEADING_CLAIMS": "Alegações ou Promessas Enganosas",
    "LOW_QUALITY_OR_DISRUPTIVE_CONTENT": "Conteúdo de Baixa Qualidade / Sensacionalista",
    "PERSONAL_ATTRIBUTES": "Atributos Pessoais Diretos ('Você tem...', 'Seu celular...')",
    "ADULT_CONTENT": "Conteúdo Adulto / Sensível / Nudez",
    "THIRD_PARTY_INFRINGEMENT": "Violação de Marca Registrada / Direitos Autorais",
    "NON_FUNCTIONAL_LANDING_PAGE": "Página de Destino Quebrada / Sem Funcionamento",
    "TRADEMARK": "Uso Indevido de Marca Registrada",
    "SPAM": "Spam / Clickbait Excessivo",
    "PROHIBITED_FINANCIAL": "Promessa Financeira / Crédito Proibido",
    "HEALTH_PERSONAL": "Saúde / Promessa Médica Irreal",
    "PRIVACY": "Privacidade / Dados Pessoais Sensíveis",
}


def _default_config():
    return {
        "scale_budget_usd": DEFAULT_SCALE_BUDGET_USD,
        "scale_daily_spend_usd": DEFAULT_SCALE_SPEND_USD,
        "brl_per_usd": DEFAULT_BRL_RATE,
        "lookback_days": DEFAULT_LOOKBACK_DAYS,
        "cron_interval_minutes": DEFAULT_CRON_INTERVAL_MIN,
        "max_accounts": 30,
        "monitored_account_ids": [],
        "auto_analyze_scaled": True,
        "auto_alert_enabled": True,
        "alert_only_scaled_on_cron": False,
        "wa_phone_number_id": "",
        "wa_access_token": "",
        "wa_to_phone": "",
        "wa_template_name": "",
        "wa_template_lang": "pt_BR",
        "wa_template_has_param": True,
        "telegram_bot_token": "",
        "telegram_chat_id": "",
        "webhook_url": "",
        "cron_key": "",
    }


def _default_state():
    return {
        "config": _default_config(),
        "last_scan_at": 0.0,
        "last_scan_iso": "",
        "last_scan_mode": "",
        "last_scan_summary": {},
        "last_scan_error": "",
        "last_global_ai": None,
        "incidents": {},  # keyed by ad_id
        "events": [],     # chronological log of new/changed rejections
    }


def _now_iso(ts=None):
    return time.strftime("%Y-%m-%d %H:%M:%S", time.localtime(ts or time.time()))


def _parse_iso_ts(iso_str):
    raw = str(iso_str or "").strip()
    if not raw:
        return 0.0
    m = re.match(r"^(\d{4}-\d{2}-\d{2})[T ](\d{2}:\d{2}:\d{2})(Z|[+-]\d{2}:?\d{2})?", raw)
    if not m:
        return 0.0
    try:
        from datetime import datetime, timezone
        tz = m.group(3) or ""
        if tz == "Z":
            tz = "+00:00"
        elif re.match(r"^[+-]\d{4}$", tz):
            tz = f"{tz[:3]}:{tz[3:]}"
        dt = datetime.fromisoformat(f"{m.group(1)}T{m.group(2)}{tz}")
        if dt.tzinfo is None:
            dt = dt.replace(tzinfo=timezone.utc)
        return dt.timestamp()
    except Exception:
        return 0.0


def _load_json_onedrive(get_graph_token_fn, timeout=6):
    if not callable(get_graph_token_fn):
        return None
    tok, _ = get_graph_token_fn()
    if not tok:
        return None
    encoded = urllib.parse.quote(ONEDRIVE_SENTINEL_REMOTE_PATH)
    meta_url = (
        f"https://graph.microsoft.com/v1.0/me/drive/root:/{encoded}"
        "?select=id,@microsoft.graph.downloadUrl,@content.downloadUrl"
    )
    try:
        req = urllib.request.Request(meta_url, headers={"Authorization": f"Bearer {tok}"}, method="GET")
        with urllib.request.urlopen(req, timeout=timeout) as resp:
            meta = json.loads(resp.read().decode("utf-8"))
        dl_url = meta.get("@microsoft.graph.downloadUrl") or meta.get("@content.downloadUrl")
        if not dl_url:
            return None
        with urllib.request.urlopen(urllib.request.Request(dl_url, method="GET"), timeout=timeout) as dl_resp:
            data = json.loads(dl_resp.read().decode("utf-8"))
        return data if isinstance(data, dict) else None
    except Exception:
        return None


def _save_json_onedrive(get_graph_token_fn, state_dict):
    if not callable(get_graph_token_fn):
        return False
    tok, _ = get_graph_token_fn()
    if not tok:
        return False
    encoded = urllib.parse.quote(ONEDRIVE_SENTINEL_REMOTE_PATH)
    put_url = f"https://graph.microsoft.com/v1.0/me/drive/root:/{encoded}:/content"
    body = json.dumps(state_dict, indent=2, ensure_ascii=False).encode("utf-8")
    req = urllib.request.Request(
        put_url,
        data=body,
        headers={"Authorization": f"Bearer {tok}", "Content-Type": "application/json; charset=utf-8"},
        method="PUT",
    )
    try:
        with urllib.request.urlopen(req, timeout=12) as resp:
            return 200 <= resp.status < 300
    except Exception:
        return False


def _merge_env_secrets_into_config(cfg, env_vars):
    merged = _default_config()
    if isinstance(cfg, dict):
        merged.update(cfg)
    if isinstance(env_vars, dict):
        if not merged.get("wa_phone_number_id") and env_vars.get("SENTINEL_WA_PHONE_NUMBER_ID"):
            merged["wa_phone_number_id"] = str(env_vars.get("SENTINEL_WA_PHONE_NUMBER_ID") or "").strip()
        if not merged.get("wa_access_token") and env_vars.get("SENTINEL_WA_ACCESS_TOKEN"):
            merged["wa_access_token"] = str(env_vars.get("SENTINEL_WA_ACCESS_TOKEN") or "").strip()
        if not merged.get("wa_to_phone") and env_vars.get("SENTINEL_WA_TO_PHONE"):
            merged["wa_to_phone"] = str(env_vars.get("SENTINEL_WA_TO_PHONE") or "").strip()
        if not merged.get("wa_template_name") and env_vars.get("SENTINEL_WA_TEMPLATE_NAME"):
            merged["wa_template_name"] = str(env_vars.get("SENTINEL_WA_TEMPLATE_NAME") or "").strip()
        if not merged.get("wa_template_lang") and env_vars.get("SENTINEL_WA_TEMPLATE_LANG"):
            merged["wa_template_lang"] = str(env_vars.get("SENTINEL_WA_TEMPLATE_LANG") or "pt_BR").strip()
        if not merged.get("telegram_bot_token") and env_vars.get("SENTINEL_TELEGRAM_BOT_TOKEN"):
            merged["telegram_bot_token"] = str(env_vars.get("SENTINEL_TELEGRAM_BOT_TOKEN") or "").strip()
        if not merged.get("telegram_chat_id") and env_vars.get("SENTINEL_TELEGRAM_CHAT_ID"):
            merged["telegram_chat_id"] = str(env_vars.get("SENTINEL_TELEGRAM_CHAT_ID") or "").strip()
        if not merged.get("webhook_url") and env_vars.get("SENTINEL_WEBHOOK_URL"):
            merged["webhook_url"] = str(env_vars.get("SENTINEL_WEBHOOK_URL") or "").strip()
        if not merged.get("cron_key") and env_vars.get("SENTINEL_CRON_KEY"):
            merged["cron_key"] = str(env_vars.get("SENTINEL_CRON_KEY") or "").strip()
    return merged


def _trim_state_for_storage(st):
    incidents = st.get("incidents") or {}
    if len(incidents) > MAX_INCIDENTS_STORED:
        ordered = sorted(
            incidents.items(),
            key=lambda kv: (bool(kv[1].get("is_scaled")), float(kv[1].get("last_seen_at") or 0.0)),
            reverse=True,
        )
        st["incidents"] = dict(ordered[:MAX_INCIDENTS_STORED])
    events = st.get("events") or []
    if len(events) > MAX_EVENTS_STORED:
        st["events"] = events[-MAX_EVENTS_STORED:]


def load_sentinel_state(local_path, env_vars=None, get_graph_token_fn=None):
    global SENTINEL_MEM
    with SENTINEL_LOCK:
        if SENTINEL_MEM is not None:
            st = json.loads(json.dumps(SENTINEL_MEM))
            st["config"] = _merge_env_secrets_into_config(st.get("config"), env_vars)
            return st

        loaded = None
        if local_path and os.path.exists(local_path):
            try:
                with open(local_path, "r", encoding="utf-8") as f:
                    d = json.load(f)
                if isinstance(d, dict):
                    loaded = d
            except Exception:
                loaded = None

        if loaded is None and env_vars and env_vars.get("ONEDRIVE_REFRESH_TOKEN"):
            remote = _load_json_onedrive(get_graph_token_fn)
            if isinstance(remote, dict):
                loaded = remote
                try:
                    with open(local_path, "w", encoding="utf-8") as f:
                        json.dump(loaded, f, indent=2, ensure_ascii=False)
                except Exception:
                    pass

        base = _default_state()
        if isinstance(loaded, dict):
            base.update(loaded)
        base["config"] = _merge_env_secrets_into_config(base.get("config"), env_vars)
        _trim_state_for_storage(base)
        SENTINEL_MEM = base
        return json.loads(json.dumps(base))


def save_sentinel_state(st, local_path, env_vars=None, get_graph_token_fn=None, async_onedrive=True):
    global SENTINEL_MEM
    _trim_state_for_storage(st)
    with SENTINEL_LOCK:
        SENTINEL_MEM = json.loads(json.dumps(st))
        if local_path:
            try:
                with open(local_path, "w", encoding="utf-8") as f:
                    json.dump(SENTINEL_MEM, f, indent=2, ensure_ascii=False)
            except Exception:
                pass
    if env_vars and env_vars.get("ONEDRIVE_REFRESH_TOKEN") and callable(get_graph_token_fn):
        copy_dict = json.loads(json.dumps(SENTINEL_MEM))
        if async_onedrive:
            threading.Thread(
                target=_save_json_onedrive,
                args=(get_graph_token_fn, copy_dict),
                daemon=True,
            ).start()
        else:
            _save_json_onedrive(get_graph_token_fn, copy_dict)


def _mask_secret(val):
    s = str(val or "").strip()
    if not s:
        return ""
    if len(s) <= 8:
        return "*" * len(s)
    return f"{s[:4]}...{s[-4:]}"


def get_public_sentinel_config(cfg, is_admin=False):
    c = _default_config()
    if isinstance(cfg, dict):
        c.update(cfg)
    pub = {
        "scale_budget_usd": float(c.get("scale_budget_usd") or DEFAULT_SCALE_BUDGET_USD),
        "scale_daily_spend_usd": float(c.get("scale_daily_spend_usd") or DEFAULT_SCALE_SPEND_USD),
        "brl_per_usd": float(c.get("brl_per_usd") or DEFAULT_BRL_RATE),
        "lookback_days": int(c.get("lookback_days") or DEFAULT_LOOKBACK_DAYS),
        "cron_interval_minutes": int(c.get("cron_interval_minutes") or DEFAULT_CRON_INTERVAL_MIN),
        "max_accounts": int(c.get("max_accounts") or 30),
        "monitored_account_ids": list(c.get("monitored_account_ids") or []),
        "auto_analyze_scaled": bool(c.get("auto_analyze_scaled", True)),
        "auto_alert_enabled": bool(c.get("auto_alert_enabled", True)),
        "alert_only_scaled_on_cron": bool(c.get("alert_only_scaled_on_cron", False)),
        "wa_phone_number_id": str(c.get("wa_phone_number_id") or "").strip() if is_admin else _mask_secret(c.get("wa_phone_number_id")),
        "has_wa_token": bool(str(c.get("wa_access_token") or "").strip()),
        "wa_to_phone": str(c.get("wa_to_phone") or "").strip() if is_admin else _mask_secret(c.get("wa_to_phone")),
        "wa_template_name": str(c.get("wa_template_name") or "").strip(),
        "wa_template_lang": str(c.get("wa_template_lang") or "pt_BR").strip(),
        "wa_template_has_param": bool(c.get("wa_template_has_param", True)),
        "has_telegram_token": bool(str(c.get("telegram_bot_token") or "").strip()),
        "telegram_chat_id": str(c.get("telegram_chat_id") or "").strip() if is_admin else _mask_secret(c.get("telegram_chat_id")),
        "has_webhook_url": bool(str(c.get("webhook_url") or "").strip()),
        "webhook_url_preview": _mask_secret(c.get("webhook_url")),
        "has_cron_key": bool(str(c.get("cron_key") or "").strip()),
        "cron_key_preview": _mask_secret(c.get("cron_key")),
    }
    return pub


def extract_campaign_metadata(campaign_name):
    raw = str(campaign_name or "").strip()
    parts = [p.strip() for p in raw.split(",") if p.strip()]
    post_id = ""
    niche = ""
    account_label = ""
    author = ""
    campaign_type = ""
    if parts and re.match(r"^\d{2,7}$", parts[0]):
        post_id = parts[0]
        if len(parts) >= 2:
            niche = parts[1]
        if len(parts) >= 3:
            account_label = parts[2]
        if len(parts) >= 4:
            author = parts[3]
        if len(parts) >= 5:
            campaign_type = parts[4]
    else:
        pm = re.search(r"(?:^|[^0-9])(\d{3,7})(?:$|[^0-9])", raw)
        if pm:
            post_id = pm.group(1)
        um = re.search(r"\b(UTM[\s\-_]*\d+|PostID(?:[\s\-_]*\d+)?)\b", raw, flags=re.IGNORECASE)
        if um:
            campaign_type = um.group(1).upper()
    return {
        "post_id": post_id,
        "niche": niche,
        "account_label": account_label,
        "author": author,
        "campaign_type": campaign_type,
    }


def _extract_creative_summary(ad_obj):
    cr = ad_obj.get("creative") if isinstance(ad_obj.get("creative"), dict) else {}
    cr_id = str(cr.get("id") or "")
    cr_name = str(cr.get("name") or "")
    bodies = []
    titles = []
    descs = []
    links = []
    page_id = ""

    if cr.get("body"):
        bodies.append(str(cr.get("body")).strip())
    if cr.get("title"):
        titles.append(str(cr.get("title")).strip())

    oss = cr.get("object_story_spec") if isinstance(cr.get("object_story_spec"), dict) else {}
    if oss.get("page_id"):
        page_id = str(oss.get("page_id"))
    for k in ("video_data", "link_data"):
        sub = oss.get(k)
        if isinstance(sub, dict):
            if sub.get("message"):
                bodies.append(str(sub.get("message")).strip())
            if sub.get("title"):
                titles.append(str(sub.get("title")).strip())
            if sub.get("name"):
                titles.append(str(sub.get("name")).strip())
            if sub.get("description"):
                descs.append(str(sub.get("description")).strip())
            if sub.get("link_description"):
                descs.append(str(sub.get("link_description")).strip())
            if sub.get("link"):
                links.append(str(sub.get("link")).strip())
            cta_link = ((sub.get("call_to_action") or {}).get("value") or {}).get("link")
            if cta_link:
                links.append(str(cta_link).strip())

    afs = cr.get("asset_feed_spec") if isinstance(cr.get("asset_feed_spec"), dict) else {}
    for b in (afs.get("bodies") or []):
        if isinstance(b, dict) and b.get("text"):
            bodies.append(str(b.get("text")).strip())
    for t in (afs.get("titles") or []):
        if isinstance(t, dict) and t.get("text"):
            titles.append(str(t.get("text")).strip())
    for d in (afs.get("descriptions") or []):
        if isinstance(d, dict) and d.get("text"):
            descs.append(str(d.get("text")).strip())
    for l_obj in (afs.get("link_urls") or []):
        if isinstance(l_obj, dict) and l_obj.get("website_url"):
            links.append(str(l_obj.get("website_url")).strip())

    story_id = str(cr.get("effective_object_story_id") or "")
    if not page_id and "_" in story_id:
        page_id = story_id.rsplit("_", 1)[0]

    def _dedup(seq):
        seen = set()
        out = []
        for s in seq:
            if s and s not in seen:
                seen.add(s)
                out.append(s)
        return out

    return {
        "creative_id": cr_id,
        "creative_name": cr_name,
        "page_id": page_id,
        "bodies": _dedup(bodies)[:3],
        "titles": _dedup(titles)[:3],
        "descriptions": _dedup(descs)[:2],
        "links": _dedup(links)[:2],
        "url_tags": str(cr.get("url_tags") or ""),
    }


def _extract_review_feedback(ad_obj):
    topics = []
    details = []
    fb = ad_obj.get("ad_review_feedback") if isinstance(ad_obj.get("ad_review_feedback"), dict) else {}
    glob = fb.get("global") if isinstance(fb.get("global"), dict) else {}
    for code, desc in glob.items():
        code_u = str(code or "").strip().upper()
        if code_u:
            topics.append(code_u)
        if desc:
            details.append(f"{code_u}: {desc}")

    ps = fb.get("placement_specific") if isinstance(fb.get("placement_specific"), dict) else {}
    for pl_name, pl_map in ps.items():
        if isinstance(pl_map, dict):
            for code, desc in pl_map.items():
                code_u = str(code or "").strip().upper()
                if code_u and code_u not in topics:
                    topics.append(code_u)
                if desc:
                    details.append(f"[{pl_name}] {code_u}: {desc}")

    for iss in (ad_obj.get("issues_info") or []):
        if not isinstance(iss, dict):
            continue
        summary = str(iss.get("error_summary") or "").strip()
        msg = str(iss.get("error_message") or "").strip()
        if summary or msg:
            details.append(" — ".join(p for p in (summary, msg) if p))

    for rec in (ad_obj.get("recommendations") or []):
        if not isinstance(rec, dict):
            continue
        r_title = str(rec.get("title") or "").strip()
        r_msg = str(rec.get("message") or "").strip()
        if r_title or r_msg:
            details.append(" — ".join(p for p in (r_title, r_msg) if p))

    if not topics and not details:
        eff = str(ad_obj.get("effective_status") or "").upper()
        if eff == "DISAPPROVED":
            details.append("Anúncio reprovado na revisão da Meta (sem detalhe textual retornado pela API — verifique a Qualidade da Conta).")
        elif eff == "WITH_ISSUES":
            details.append("Anúncio ativo/pausado com aviso ou limitação de entrega (WITH_ISSUES).")

    human_topics = [POLICY_CODE_LABELS_PT.get(t, t) for t in topics]
    signature = hashlib.sha256(
        json.dumps({"topics": topics, "details": details[:4], "st": ad_obj.get("effective_status")}, sort_keys=True).encode("utf-8")
    ).hexdigest()[:12]

    return {
        "policy_codes": topics,
        "policy_labels": human_topics,
        "feedback_details": details[:6],
        "feedback_signature": signature,
    }


def _to_usd(minor_amount, currency="USD", brl_rate=DEFAULT_BRL_RATE):
    val = float(minor_amount or 0) / 100.0
    cur = str(currency or "USD").upper()
    if cur == "BRL" and brl_rate > 0:
        return round(val / brl_rate, 2), round(val, 2)
    return round(val, 2), round(val, 2)


def _fetch_ads_with_fallback(graph_fn, acc_id, manual_token=""):
    filter_json = json.dumps([
        {"field": "effective_status", "operator": "IN", "value": ["DISAPPROVED", "WITH_ISSUES"]}
    ])
    field_sets = [
        "id,name,status,effective_status,adset_id,campaign_id,updated_time,created_time,ad_review_feedback,issues_info,recommendations,creative{id,name,title,body,object_story_spec,asset_feed_spec,effective_object_story_id,url_tags}",
        "id,name,status,effective_status,adset_id,campaign_id,updated_time,created_time,ad_review_feedback,creative{id,name,title,body,object_story_spec,asset_feed_spec,effective_object_story_id,url_tags}",
        "id,name,status,effective_status,adset_id,campaign_id,updated_time,created_time,creative{id,name,title,body,object_story_spec,effective_object_story_id}",
    ]
    last_err = None
    for fields in field_sets:
        qs = urllib.parse.urlencode({
            "fields": fields,
            "filtering": filter_json,
            "limit": "60",
        })
        st_code, res = graph_fn("GET", f"/v21.0/{acc_id}/ads?{qs}", None, manual_token, False)
        if 200 <= st_code < 300 and isinstance(res, dict) and isinstance(res.get("data"), list):
            return True, res.get("data") or [], ""
        err_obj = (res or {}).get("error") if isinstance(res, dict) else {}
        err_msg = str((err_obj or {}).get("message") or f"HTTP {st_code}")
        err_code = (err_obj or {}).get("code")
        last_err = err_msg
        if (err_obj or {}).get("is_circuit_breaker") or st_code == 429:
            return False, [], err_msg
        if err_code == 100 or "nonexisting field" in err_msg.lower():
            continue
        return False, [], err_msg
    return False, [], (last_err or "Falha ao listar anúncios rejeitados")


def _compute_recurrence_patterns(incidents_dict):
    items = list((incidents_dict or {}).values())
    by_post = {}
    by_page = {}
    by_account = {}
    by_policy = {}
    by_creative = {}
    by_country = {}

    def _bump(bucket, key, label, item):
        if not key:
            return
        row = bucket.setdefault(key, {
            "key": key,
            "label": label or key,
            "total": 0,
            "scaled_count": 0,
            "active_disapproved": 0,
            "accounts": set(),
            "posts": set(),
        })
        row["total"] += 1
        if item.get("is_scaled"):
            row["scaled_count"] += 1
        if str(item.get("effective_status") or "").upper() == "DISAPPROVED":
            row["active_disapproved"] += 1
        if item.get("account_name"):
            row["accounts"].add(item["account_name"])
        if item.get("post_id"):
            row["posts"].add(item["post_id"])

    for it in items:
        post_key = it.get("post_id") or ""
        if post_key:
            post_lbl = f"Post {post_key}" + (f" ({it.get('niche')})" if it.get("niche") else "")
            _bump(by_post, post_key, post_lbl, it)
        page_key = it.get("page_id") or ""
        if page_key:
            page_lbl = it.get("page_name") or f"Página {page_key}"
            _bump(by_page, page_key, page_lbl, it)
        acc_key = it.get("account_id") or ""
        if acc_key:
            _bump(by_account, acc_key, it.get("account_name") or acc_key, it)
        ad_slot = str(it.get("ad_name") or "").strip()
        if ad_slot:
            _bump(by_creative, ad_slot.lower(), ad_slot, it)
        cty = str(it.get("adset_name") or "").strip()
        if cty:
            _bump(by_country, cty.lower(), cty, it)
        codes = it.get("policy_codes") or []
        if codes:
            for c in codes:
                _bump(by_policy, c, POLICY_CODE_LABELS_PT.get(c, c), it)
        else:
            _bump(by_policy, it.get("effective_status") or "OUTRO", it.get("effective_status") or "Outro", it)

    def _finalize(bucket, limit=8):
        out = []
        for row in bucket.values():
            out.append({
                "key": row["key"],
                "label": row["label"],
                "total": row["total"],
                "scaled_count": row["scaled_count"],
                "active_disapproved": row["active_disapproved"],
                "accounts_count": len(row["accounts"]),
                "posts_count": len(row["posts"]),
            })
        out.sort(key=lambda r: (r["scaled_count"], r["total"], r["active_disapproved"]), reverse=True)
        return out[:limit]

    return {
        "top_posts": _finalize(by_post),
        "top_pages": _finalize(by_page),
        "top_accounts": _finalize(by_account),
        "top_policies": _finalize(by_policy),
        "top_creatives": _finalize(by_creative),
        "top_countries": _finalize(by_country),
    }


def _build_rule_based_fallback_analysis(incident, recurrence_info):
    topics = set(incident.get("policy_codes") or [])
    is_scaled = bool(incident.get("is_scaled"))
    budget = float(incident.get("daily_budget_usd") or 0.0)
    siblings_active = int(incident.get("adset_active_ads") or 0)
    siblings_rejected = int(incident.get("adset_rejected_ads") or 0)
    post_rec = int(recurrence_info.get("post_rejections") or 1)
    page_rec = int(recurrence_info.get("page_rejections") or 1)
    slot_rec = int(recurrence_info.get("creative_rejections") or 1)

    if siblings_active >= 2 and siblings_rejected == 1 and not ({"CIRCUMVENTING_SYSTEMS", "UNACCEPTABLE_BUSINESS_PRACTICES"} & topics):
        verdict = "TROCAR_CRIATIVO"
        root = "Criativo Isolado"
        summary = f"Apenas este criativo ('{incident.get('ad_name')}') caiu enquanto {siblings_active} anúncio(s) seguem ativos no conjunto."
        actions = [
            f"Deixe o conjunto rodando (há {siblings_active} criativo(s) ativos sem bloqueio) e substitua só este anúncio.",
            "Se for vídeo (ex.: 01..06), suba uma variação visual diferente sem textos sensacionalistas ou overlays agressivos.",
        ]
    elif page_rec >= 3 and page_rec >= post_rec:
        verdict = "TROCAR_PAGINA"
        root = "Página do Facebook Reincidente"
        summary = f"Esta página já acumulou {page_rec} rejeições registradas — risco alto de derrubar conjuntos em sequência."
        actions = [
            "Troque imediatamente para outra página limpa da mesma BM ao duplicar novos conjuntos.",
            "Não force nova revisão em lote nesta página para não aumentar score negativo na Qualidade da Conta.",
        ]
    elif "CIRCUMVENTING_SYSTEMS" in topics or "UNACCEPTABLE_BUSINESS_PRACTICES" in topics:
        verdict = "REDUZIR_ORCAMENTO" if is_scaled else "REVISAR_COPY_URL"
        root = "Política Crítica (Copy / URL / Presell)"
        summary = "Rejeição por política severa (Evasão / Prática Inaceitável). Evite escalar orçamento até limpar copy, CTA e página de destino."
        actions = [
            "Reduza o orçamento escalado ou pause o conjunto afetado antes de subir variações.",
            "Revise palavras no Texto Principal / Títulos que possam sugerir 'ganho garantido', 'espionagem', 'hack' ou promessa irreal.",
            "Verifique se o domínio/artigo de destino abre rápido sem redirecionamentos bloqueados.",
        ]
    elif is_scaled and siblings_active == 0:
        verdict = "REINICIAR_CAMPANHA"
        root = "Conjunto Escalado Sem Anúncios Ativos"
        summary = f"Conjunto escalado (${budget:.2f}/dia) ficou sem nenhum anúncio ativo após rejeição."
        actions = [
            "Pause este conjunto para não ficar preso em entrega nula e suba uma campanha/conjunto limpo em $1/dia com os criativos aprovados + página nova.",
            "Só reescale após 24–48h estável sem novas rejeições.",
        ]
    elif post_rec >= 3:
        verdict = "REVISAR_COPY_URL"
        root = "Post / Nicho Reincidente"
        summary = f"O Post {incident.get('post_id') or 'atual'} caiu {post_rec}x recentemente — o problema está no ângulo, texto ou página de destino."
        actions = [
            "Reescreva os 2 Textos Principais e os 3 Títulos suavizando termos sensíveis para a política da Meta.",
            "Prefira criativos educativos/informativos (como funciona o app oficial) em vez de promessas diretas.",
        ]
    else:
        verdict = "TROCAR_CRIATIVO" if slot_rec >= 2 else "MANTER"
        root = "Revisão Pontual de Política"
        summary = "Queda pontual registrada. Avalie se os outros anúncios do conjunto continuam entregando normalmente."
        actions = [
            "Confira os outros anúncios do mesmo conjunto no Gerenciador.",
            "Se a entrega caiu junto, substitua o anúncio reprovado e monitore nas próximas horas.",
        ]

    if is_scaled and verdict not in ("REDUZIR_ORCAMENTO", "REINICIAR_CAMPANHA") and siblings_active == 0:
        actions.insert(0, f"Atenção: conjunto escalado (${budget:.2f}/dia) sem entrega ativa — evite desperdiçar orçamento ao reativar direto.")

    return {
        "verdict": verdict,
        "urgency": "critica" if (is_scaled and siblings_active == 0) else ("alta" if is_scaled or page_rec >= 3 else "media"),
        "root_cause_category": root,
        "summary": summary,
        "why_dropping": f"Status {incident.get('effective_status')} • Post recorrente ({post_rec}x), Página ({page_rec}x), Criativo '{incident.get('ad_name')}' ({slot_rec}x).",
        "recommended_actions": actions,
        "safe_copy_suggestion": "",
        "source": "regras_locais",
        "analyzed_at": _now_iso(),
    }


def analyze_incident_with_gemini(incident, all_incidents, api_key=""):
    inc_list = list((all_incidents or {}).values())
    post_id = incident.get("post_id") or ""
    page_id = incident.get("page_id") or ""
    ad_name = str(incident.get("ad_name") or "").lower()

    recurrence_info = {
        "post_rejections": sum(1 for x in inc_list if post_id and x.get("post_id") == post_id),
        "page_rejections": sum(1 for x in inc_list if page_id and x.get("page_id") == page_id),
        "creative_rejections": sum(1 for x in inc_list if ad_name and str(x.get("ad_name") or "").lower() == ad_name),
        "account_rejections": sum(1 for x in inc_list if x.get("account_id") == incident.get("account_id")),
    }

    clean_key = str(api_key or "").strip()
    if not clean_key:
        return _build_rule_based_fallback_analysis(incident, recurrence_info)

    prompt_ctx = {
        "account": incident.get("account_name"),
        "campaign": incident.get("campaign_name"),
        "post_id": post_id,
        "niche": incident.get("niche"),
        "adset": incident.get("adset_name"),
        "daily_budget_usd": incident.get("daily_budget_usd"),
        "is_scaled": incident.get("is_scaled"),
        "spend_3d_usd": incident.get("spend_3d_usd"),
        "spend_today_usd": incident.get("spend_today_usd"),
        "ctr": incident.get("ctr"),
        "cpm": incident.get("cpm"),
        "ad_name": incident.get("ad_name"),
        "effective_status": incident.get("effective_status"),
        "policy_codes": incident.get("policy_codes"),
        "feedback_details": incident.get("feedback_details"),
        "page_name": incident.get("page_name"),
        "page_id": page_id,
        "creative_bodies": incident.get("bodies"),
        "creative_titles": incident.get("titles"),
        "creative_descriptions": incident.get("descriptions"),
        "links": incident.get("links"),
        "sibling_ads_in_adset": {
            "active_count": incident.get("adset_active_ads"),
            "rejected_count": incident.get("adset_rejected_ads"),
        },
        "recurrence_across_history": recurrence_info,
    }

    prompt = (
        "Você é um Gestor de Tráfego Sênior especialista em Política do Meta Ads (arbitragem de conteúdo/apps, ABO $1/dia e campanhas escaladas).\n"
        "Analise o incidente de anúncio rejeitado / com problemas abaixo e responda em JSON ESTRITO com as chaves:\n"
        "{\n"
        '  "verdict": "MANTER" | "REDUZIR_ORCAMENTO" | "TROCAR_CRIATIVO" | "TROCAR_PAGINA" | "REVISAR_COPY_URL" | "REINICIAR_CAMPANHA" | "PAUSAR_AGORA",\n'
        '  "urgency": "critica" | "alta" | "media" | "baixa",\n'
        '  "root_cause_category": "frase curta da causa raiz (ex: Criativo isolado, Página queimada, Copy/Promessa, Escala brusca, URL/Site)",\n'
        '  "summary": "diagnóstico objetivo em 1-2 frases em português",\n'
        '  "why_dropping": "explicação técnica conectando feedback da Meta, texto/criativo, página, orçamento escalado e reincidência",\n'
        '  "recommended_actions": ["passo prático 1", "passo prático 2", "passo prático 3"],\n'
        '  "safe_copy_suggestion": "se o texto principal ou título tiver risco de política, sugira uma versão segura; senão string vazia"\n'
        "}\n\n"
        f"DADOS DO INCIDENTE:\n{json.dumps(prompt_ctx, ensure_ascii=False, indent=2)}"
    )

    payload = {
        "contents": [{"parts": [{"text": prompt}]}],
        "generationConfig": {"temperature": 0.2, "responseMimeType": "application/json"},
    }

    for model_id in studio_engine.GEMINI_TEXT_MODELS:
        url = f"https://generativelanguage.googleapis.com/v1beta/models/{urllib.parse.quote(model_id)}:generateContent"
        try:
            res_json, _, _ = studio_engine._post_gemini_json(url, payload, clean_key)
        except Exception:
            break
        if not res_json:
            continue
        for cand in (res_json.get("candidates") or []):
            parts = ((cand or {}).get("content") or {}).get("parts") or []
            raw_txt = "".join(str(p.get("text") or "") for p in parts if isinstance(p, dict)).strip()
            raw_txt = re.sub(r"^```(?:json)?\s*|\s*```$", "", raw_txt, flags=re.IGNORECASE).strip()
            if not raw_txt:
                continue
            try:
                parsed = json.loads(raw_txt)
                if parsed.get("verdict") and parsed.get("summary"):
                    parsed["source"] = f"gemini:{model_id}"
                    parsed["analyzed_at"] = _now_iso()
                    if not isinstance(parsed.get("recommended_actions"), list):
                        parsed["recommended_actions"] = []
                    return parsed
            except Exception:
                continue

    return _build_rule_based_fallback_analysis(incident, recurrence_info)


def analyze_global_patterns_with_gemini(st, api_key=""):
    items = list((st.get("incidents") or {}).values())
    scaled = [x for x in items if x.get("is_scaled")]
    scaled.sort(key=lambda x: (float(x.get("daily_budget_usd") or 0), float(x.get("last_seen_at") or 0)), reverse=True)
    patterns = _compute_recurrence_patterns(st.get("incidents") or {})

    if not items:
        return {
            "summary": "Nenhum anúncio rejeitado ou com problema registrado no momento.",
            "priority_plan": [],
            "patterns_insight": "",
            "source": "vazio",
            "analyzed_at": _now_iso(),
        }

    clean_key = str(api_key or "").strip()
    if not clean_key:
        top_post = (patterns.get("top_posts") or [{}])[0]
        top_page = (patterns.get("top_pages") or [{}])[0]
        return {
            "summary": f"{len(scaled)} incidente(s) em campanhas/conjuntos escalados e {len(items)} rejeições no histórico.",
            "patterns_insight": (
                f"Maior reincidência: {top_post.get('label', '-')} ({top_post.get('total', 0)}x) | "
                f"Página mais afetada: {top_page.get('label', '-')} ({top_page.get('total', 0)}x)."
            ),
            "priority_plan": [
                "Priorize substituir ou reiniciar primeiro os conjuntos escalados (>$1/dia) que ficaram com 0 anúncios ativos.",
                "Rotacione para páginas limpas nos nichos reincidentes e evite repetir o mesmo vídeo que caiu em contas diferentes.",
            ],
            "source": "regras_locais",
            "analyzed_at": _now_iso(),
        }

    digest = {
        "total_incidents": len(items),
        "scaled_incidents_count": len(scaled),
        "recurrence_patterns": patterns,
        "top_scaled_examples": [
            {
                "account": x.get("account_name"),
                "campaign": x.get("campaign_name"),
                "adset": x.get("adset_name"),
                "budget_usd": x.get("daily_budget_usd"),
                "spend_3d_usd": x.get("spend_3d_usd"),
                "ad_name": x.get("ad_name"),
                "status": x.get("effective_status"),
                "policy": x.get("policy_codes"),
                "page": x.get("page_name") or x.get("page_id"),
                "titles": x.get("titles"),
                "bodies": [b[:180] for b in (x.get("bodies") or [])[:1]],
                "active_siblings": x.get("adset_active_ads"),
            }
            for x in scaled[:12]
        ],
    }

    prompt = (
        "Você é um Diretor de Performance e Compliance em Meta Ads.\n"
        "Analise o panorama geral de quedas/rejeições (com foco nas campanhas ESCALADAS > $1/dia) e devolva JSON ESTRITO:\n"
        "{\n"
        '  "summary": "resumo executivo em português explicando o cenário atual das escaladas",\n'
        '  "patterns_insight": "principal padrão de causa raiz (se é página queimada, criativo X, copy/nicho ou gatilho de escala)",\n'
        '  "priority_plan": ["ação prioritária 1", "ação prioritária 2", "ação prioritária 3", "ação prioritária 4"]\n'
        "}\n\n"
        f"DADOS CONSOLIDADOS:\n{json.dumps(digest, ensure_ascii=False, indent=2)}"
    )

    payload = {
        "contents": [{"parts": [{"text": prompt}]}],
        "generationConfig": {"temperature": 0.25, "responseMimeType": "application/json"},
    }
    for model_id in studio_engine.GEMINI_TEXT_MODELS:
        url = f"https://generativelanguage.googleapis.com/v1beta/models/{urllib.parse.quote(model_id)}:generateContent"
        try:
            res_json, _, _ = studio_engine._post_gemini_json(url, payload, clean_key)
        except Exception:
            break
        if not res_json:
            continue
        for cand in (res_json.get("candidates") or []):
            parts = ((cand or {}).get("content") or {}).get("parts") or []
            raw_txt = "".join(str(p.get("text") or "") for p in parts if isinstance(p, dict)).strip()
            raw_txt = re.sub(r"^```(?:json)?\s*|\s*```$", "", raw_txt, flags=re.IGNORECASE).strip()
            if not raw_txt:
                continue
            try:
                parsed = json.loads(raw_txt)
                if parsed.get("summary"):
                    parsed["source"] = f"gemini:{model_id}"
                    parsed["analyzed_at"] = _now_iso()
                    return parsed
            except Exception:
                continue

    return analyze_global_patterns_with_gemini(st, api_key="")


def _send_telegram_message(bot_token, chat_id, text):
    tok = str(bot_token or "").strip()
    cid = str(chat_id or "").strip()
    if not tok or not cid:
        return False, "Bot Token ou Chat ID ausente"
    url = f"https://api.telegram.org/bot{urllib.parse.quote(tok, safe=':')}/sendMessage"
    body = json.dumps({
        "chat_id": cid,
        "text": text[:4000],
        "disable_web_page_preview": True,
    }).encode("utf-8")
    req = urllib.request.Request(url, data=body, headers={"Content-Type": "application/json"}, method="POST")
    try:
        with urllib.request.urlopen(req, timeout=12) as resp:
            return 200 <= resp.status < 300, ""
    except urllib.error.HTTPError as e:
        return False, f"Telegram HTTP {e.code}"
    except Exception as e:
        return False, str(e)


def _send_webhook_message(webhook_url, text, payload_extra=None):
    url = str(webhook_url or "").strip()
    if not url or not (url.startswith("https://") or url.startswith("http://")):
        return False, "Webhook URL inválida"
    body_dict = {
        "content": text[:1950],  # Compatível com Discord e genéricos
        "text": text[:3900],     # Compatível com Slack / Make / n8n
        "event": "twod_sentinel_alert",
        "timestamp": _now_iso(),
    }
    if isinstance(payload_extra, dict):
        body_dict["data"] = payload_extra
    req = urllib.request.Request(
        url,
        data=json.dumps(body_dict, ensure_ascii=False).encode("utf-8"),
        headers={"Content-Type": "application/json"},
        method="POST",
    )
    try:
        with urllib.request.urlopen(req, timeout=12) as resp:
            return 200 <= resp.status < 300, ""
    except urllib.error.HTTPError as e:
        return False, f"Webhook HTTP {e.code}"
    except Exception as e:
        return False, str(e)


def _send_whatsapp_cloud_message(cfg, text_msg, compact_summary=""):
    phone_id = re.sub(r"\D+", "", str(cfg.get("wa_phone_number_id") or ""))
    wa_tok = str(cfg.get("wa_access_token") or "").strip()
    to_digits = re.sub(r"\D+", "", str(cfg.get("wa_to_phone") or ""))
    if not phone_id or not wa_tok or not to_digits:
        return False, "Phone Number ID, Token WhatsApp ou número destino ausente"

    tpl_name = str(cfg.get("wa_template_name") or "").strip()
    tpl_lang = str(cfg.get("wa_template_lang") or "pt_BR").strip() or "pt_BR"

    if tpl_name:
        if tpl_name.lower() == "hello_world" and tpl_lang == "pt_BR":
            tpl_lang = "en_US"
        tpl_obj = {
            "name": tpl_name,
            "language": {"code": tpl_lang},
        }
        if tpl_name.lower() != "hello_world" and cfg.get("wa_template_has_param", True):
            raw_param = str(compact_summary or text_msg or "Alerta Sentinela TwoD Hub")
            sanitized = re.sub(r"[\r\n\t]+", " | ", raw_param)
            sanitized = re.sub(r" {2,}", " ", sanitized).strip()[:950] or "Alerta Sentinela TwoD Hub"
            tpl_obj["components"] = [
                {
                    "type": "body",
                    "parameters": [{"type": "text", "text": sanitized}],
                }
            ]
        payload = {
            "messaging_product": "whatsapp",
            "to": to_digits,
            "type": "template",
            "template": tpl_obj,
        }
    else:
        payload = {
            "messaging_product": "whatsapp",
            "recipient_type": "individual",
            "to": to_digits,
            "type": "text",
            "text": {"preview_url": False, "body": str(text_msg or "")[:4000]},
        }

    url = f"https://graph.facebook.com/v21.0/{phone_id}/messages"
    req = urllib.request.Request(
        url,
        data=json.dumps(payload, ensure_ascii=False).encode("utf-8"),
        headers={
            "Authorization": f"Bearer {wa_tok}",
            "Content-Type": "application/json",
        },
        method="POST",
    )
    try:
        with urllib.request.urlopen(req, timeout=15) as resp:
            return 200 <= resp.status < 300, ""
    except urllib.error.HTTPError as e:
        raw_err = e.read().decode("utf-8", errors="replace")
        if wa_tok in raw_err:
            raw_err = raw_err.replace(wa_tok, "[REDACTED]")
        try:
            err_j = json.loads(raw_err).get("error") or {}
            details = ((err_j.get("error_data") or {}).get("details")) or ""
            msg = err_j.get("message") or raw_err
            if details:
                msg = f"{msg} ({details})"
            return False, f"WhatsApp Cloud HTTP {e.code}: {msg[:260]}"
        except Exception:
            return False, f"WhatsApp Cloud HTTP {e.code}: {raw_err[:200]}"
    except Exception as e:
        s = str(e)
        if wa_tok in s:
            s = s.replace(wa_tok, "[REDACTED]")
        return False, s


def dispatch_sentinel_alerts(cfg, new_incidents, test_mode=False):
    wa_ok_cfg = bool(
        re.sub(r"\D+", "", str(cfg.get("wa_phone_number_id") or ""))
        and str(cfg.get("wa_access_token") or "").strip()
        and re.sub(r"\D+", "", str(cfg.get("wa_to_phone") or ""))
    )
    tg_tok = str(cfg.get("telegram_bot_token") or "").strip()
    tg_chat = str(cfg.get("telegram_chat_id") or "").strip()
    wh_url = str(cfg.get("webhook_url") or "").strip()

    if test_mode:
        msg = (
            "🛡️ TwoD Hub — Sentinela 24h ATIVO!\n"
            f"Teste de alerta disparado em {_now_iso()}.\n"
            "Quando uma campanha escalada ou anúncio cair na Meta, você receberá o diagnóstico aqui na hora."
        )
        compact_test = f"Teste OK em {_now_iso()} — Sentinela 24h conectado para monitorar quedas e campanhas escaladas."
        results = {}
        if wa_ok_cfg:
            ok, err = _send_whatsapp_cloud_message(cfg, msg, compact_summary=compact_test)
            results["whatsapp"] = {"ok": ok, "error": err}
        if tg_tok and tg_chat:
            ok, err = _send_telegram_message(tg_tok, tg_chat, msg)
            results["telegram"] = {"ok": ok, "error": err}
        if wh_url:
            ok, err = _send_webhook_message(wh_url, msg, {"test": True})
            results["webhook"] = {"ok": ok, "error": err}
        if not results:
            return {"sent": False, "error": "Configure WhatsApp Cloud API, Telegram ou Webhook URL antes de testar."}
        any_ok = any(v.get("ok") for v in results.values())
        first_err = next((v.get("error") for v in results.values() if not v.get("ok") and v.get("error")), "")
        return {"sent": any_ok, "channels": results, **({"error": first_err} if (not any_ok and first_err) else {})}

    if not cfg.get("auto_alert_enabled", True) or not new_incidents:
        return {"sent": False, "reason": "skipped"}

    to_alert = list(new_incidents)
    if cfg.get("alert_only_scaled_on_cron"):
        to_alert = [x for x in to_alert if x.get("is_scaled")]
    if not to_alert:
        return {"sent": False, "reason": "no_scaled_incidents"}

    to_alert.sort(key=lambda x: (bool(x.get("is_scaled")), float(x.get("daily_budget_usd") or 0)), reverse=True)
    lines = [f"🚨 Sentinela TwoD Hub — {len(to_alert)} nova(s) queda(s)/rejeição(ões) na Meta:"]
    compact_parts = []
    for inc in to_alert[:6]:
        scale_tag = f"🔥 ESCALADA ${inc.get('daily_budget_usd', 0):.2f}/dia" if inc.get("is_scaled") else f"${inc.get('daily_budget_usd', 0):.2f}/dia"
        pol = ", ".join(inc.get("policy_codes") or [inc.get("effective_status") or "DISAPPROVED"])
        ai_verdict = (inc.get("ai_analysis") or {}).get("verdict") or ""
        ai_line = f"\n   🤖 IA: {ai_verdict} — {(inc.get('ai_analysis') or {}).get('summary', '')}" if ai_verdict else ""
        lines.append(
            f"• [{scale_tag}] {inc.get('account_name')}\n"
            f"  Camp: {inc.get('campaign_name')}\n"
            f"  Conj: {inc.get('adset_name')} | Anúncio: {inc.get('ad_name')} | Motivo: {pol}{ai_line}"
        )
    for inc in to_alert[:3]:
        s_tag = f"ESCALADA ${inc.get('daily_budget_usd', 0):.2f}/dia" if inc.get("is_scaled") else f"${inc.get('daily_budget_usd', 0):.2f}/dia"
        pol = ", ".join(inc.get("policy_codes") or [inc.get("effective_status") or "DISAPPROVED"])
        ai_v = (inc.get("ai_analysis") or {}).get("verdict") or ""
        compact_parts.append(
            f"[{s_tag}] {inc.get('account_name')} • {inc.get('campaign_name')} • Anúncio {inc.get('ad_name')} ({pol})" + (f" -> IA: {ai_v}" if ai_v else "")
        )
    compact_summary = f"{len(to_alert)} queda(s) Meta: " + " | ".join(compact_parts)
    if len(to_alert) > 3:
        compact_summary += f" (+{len(to_alert) - 3} na dash)"

    if len(to_alert) > 6:
        lines.append(f"... e mais {len(to_alert) - 6} item(ns). Confira na aba Sentinela da dashboard.")
    msg = "\n".join(lines)

    results = {}
    if wa_ok_cfg:
        ok, err = _send_whatsapp_cloud_message(cfg, msg, compact_summary=compact_summary)
        results["whatsapp"] = {"ok": ok, "error": err}
    if tg_tok and tg_chat:
        ok, err = _send_telegram_message(tg_tok, tg_chat, msg)
        results["telegram"] = {"ok": ok, "error": err}
    if wh_url:
        ok, err = _send_webhook_message(wh_url, msg, {"count": len(to_alert)})
        results["webhook"] = {"ok": ok, "error": err}
    return {"sent": any(v.get("ok") for v in results.values()), "channels": results, "count": len(to_alert)}


def run_sentinel_scan(
    *,
    local_path,
    env_vars,
    graph_fn,
    get_guard_state_fn,
    get_graph_token_fn=None,
    manual_token="",
    account_ids=None,
    mode="manual",
    deep=True,
    force=False,
    is_admin=False,
):
    if not SENTINEL_SCAN_IN_FLIGHT.acquire(blocking=False):
        return {"success": False, "busy": True, "error": "Já existe uma varredura do Sentinela em andamento."}

    try:
        st = load_sentinel_state(local_path, env_vars=env_vars, get_graph_token_fn=get_graph_token_fn)
        cfg = st["config"]

        now_ts = time.time()
        min_interval = max(3, int(cfg.get("cron_interval_minutes") or DEFAULT_CRON_INTERVAL_MIN)) * 60
        if mode == "cron" and not force and st.get("last_scan_at") and (now_ts - float(st["last_scan_at"]) < min_interval - 20):
            return {
                "success": True,
                "skipped_recent": True,
                "last_scan_iso": st.get("last_scan_iso"),
                "summary": st.get("last_scan_summary") or {},
            }

        guard_now = get_guard_state_fn() if callable(get_guard_state_fn) else {}
        if float(guard_now.get("circuit_open_until") or 0) > now_ts:
            return {"success": False, "quota_paused": True, "error": "Anti-rajada da Meta ativo no momento. Aguarde liberar."}
        quota_cap = 75 if mode == "cron" else 88
        if int(((guard_now.get("last_usage") or {}).get("max_pct")) or 0) >= quota_cap:
            return {"success": False, "quota_paused": True, "error": f"Cota da Meta acima de {quota_cap}% — varredura adiada para proteger suas duplicações."}

        # 1. Descobrir contas de anúncio
        accounts = []
        next_path = "/v21.0/me/adaccounts?fields=id,name,account_id,account_status,currency&limit=150"
        for _ in range(3):
            if not next_path:
                break
            sc, res = graph_fn("GET", next_path, None, manual_token, False)
            if not (200 <= sc < 300) or not isinstance(res, dict):
                err_msg = str(((res or {}).get("error") or {}).get("message") or f"HTTP {sc}")
                if not accounts:
                    st["last_scan_error"] = err_msg
                    save_sentinel_state(st, local_path, env_vars=env_vars, get_graph_token_fn=get_graph_token_fn)
                    return {"success": False, "error": f"Erro ao listar contas Meta: {err_msg}"}
                break
            accounts.extend(res.get("data") or [])
            next_path = (res.get("paging") or {}).get("next") or ""

        wanted_ids = set(str(x).strip() for x in (account_ids or cfg.get("monitored_account_ids") or []) if str(x).strip())
        if wanted_ids:
            target_accounts = [a for a in accounts if str(a.get("id")) in wanted_ids]
        else:
            target_accounts = [a for a in accounts if int(a.get("account_status") or 0) == 1]

        max_accs = max(1, min(60, int(cfg.get("max_accounts") or 30)))
        target_accounts = target_accounts[:max_accs]

        scale_budget_usd = float(cfg.get("scale_budget_usd") or DEFAULT_SCALE_BUDGET_USD)
        scale_spend_usd = float(cfg.get("scale_daily_spend_usd") or DEFAULT_SCALE_SPEND_USD)
        brl_rate = float(cfg.get("brl_per_usd") or DEFAULT_BRL_RATE)
        lookback_days = int(cfg.get("lookback_days") or DEFAULT_LOOKBACK_DAYS)
        cutoff_ts = (now_ts - lookback_days * 86400) if lookback_days > 0 else 0.0

        gemini_key = str((env_vars or {}).get("GEMINI_API_KEY") or "").strip()
        incidents = st.get("incidents") or {}
        events = st.get("events") or []

        scanned_accounts = 0
        partial_due_to_quota = False
        new_incidents = []
        active_ad_ids_seen = set()
        errors_by_account = []

        for idx_acc, acc in enumerate(target_accounts):
            if idx_acc > 0:
                time.sleep(0.25)
                g_chk = get_guard_state_fn() if callable(get_guard_state_fn) else {}
                if float(g_chk.get("circuit_open_until") or 0) > time.time() or int(((g_chk.get("last_usage") or {}).get("max_pct")) or 0) >= quota_cap:
                    partial_due_to_quota = True
                    break

            acc_id = str(acc.get("id") or "")
            acc_name = str(acc.get("name") or acc_id)
            acc_curr = str(acc.get("currency") or "USD").upper()
            if not acc_id:
                continue

            ok_ads, ads_list, ad_err = _fetch_ads_with_fallback(graph_fn, acc_id, manual_token=manual_token)
            scanned_accounts += 1
            if not ok_ads:
                errors_by_account.append({"account_id": acc_id, "account_name": acc_name, "error": ad_err})
                if "anti-rajada" in ad_err.lower() or "rate" in ad_err.lower():
                    partial_due_to_quota = True
                    break
                continue

            if not ads_list:
                continue

            # Carrega contexto de adsets, campaigns, páginas e insights somente para contas com rejeições!
            adsets_map = {}
            campaigns_map = {}
            pages_map = {}
            insights_3d = {}
            insights_today = {}
            sibling_counts = {}

            sc_as, res_as = graph_fn(
                "GET",
                f"/v21.0/{acc_id}/adsets?fields=id,name,daily_budget,lifetime_budget,status,effective_status,campaign_id&limit=150",
                None,
                manual_token,
                False,
            )
            if 200 <= sc_as < 300 and isinstance(res_as, dict):
                for a_s in (res_as.get("data") or []):
                    if a_s.get("id"):
                        adsets_map[str(a_s["id"])] = a_s

            sc_cp, res_cp = graph_fn(
                "GET",
                f"/v21.0/{acc_id}/campaigns?fields=id,name,status,effective_status,daily_budget,lifetime_budget,objective&limit=150",
                None,
                manual_token,
                False,
            )
            if 200 <= sc_cp < 300 and isinstance(res_cp, dict):
                for cp in (res_cp.get("data") or []):
                    if cp.get("id"):
                        campaigns_map[str(cp["id"])] = cp

            sc_pg, res_pg = graph_fn(
                "GET",
                f"/v21.0/{acc_id}/promote_pages?fields=id,name&limit=100",
                None,
                manual_token,
                False,
            )
            if 200 <= sc_pg < 300 and isinstance(res_pg, dict):
                for pg in (res_pg.get("data") or []):
                    if pg.get("id"):
                        pages_map[str(pg["id"])] = str(pg.get("name") or "")

            impacted_adset_ids = list({str(a.get("adset_id")) for a in ads_list if a.get("adset_id")})
            if impacted_adset_ids:
                batch_ids = impacted_adset_ids[:30]
                flt_sib = json.dumps([{"field": "adset.id", "operator": "IN", "value": batch_ids}])
                sc_sib, res_sib = graph_fn(
                    "GET",
                    f"/v21.0/{acc_id}/ads?fields=id,adset_id,effective_status&filtering={urllib.parse.quote(flt_sib)}&limit=250",
                    None,
                    manual_token,
                    False,
                )
                if 200 <= sc_sib < 300 and isinstance(res_sib, dict):
                    for sb in (res_sib.get("data") or []):
                        asid = str(sb.get("adset_id") or "")
                        if not asid:
                            continue
                        bucket = sibling_counts.setdefault(asid, {"active": 0, "rejected": 0})
                        eff_s = str(sb.get("effective_status") or "").upper()
                        if eff_s == "ACTIVE":
                            bucket["active"] += 1
                        elif eff_s in ("DISAPPROVED", "WITH_ISSUES"):
                            bucket["rejected"] += 1

            if deep:
                sc_i3, res_i3 = graph_fn(
                    "GET",
                    f"/v21.0/{acc_id}/insights?level=adset&date_preset=last_3d&fields=adset_id,spend,impressions,clicks,cpm,ctr,cpc&limit=150",
                    None,
                    manual_token,
                    False,
                )
                if 200 <= sc_i3 < 300 and isinstance(res_i3, dict):
                    for row in (res_i3.get("data") or []):
                        if row.get("adset_id"):
                            insights_3d[str(row["adset_id"])] = row

                sc_it, res_it = graph_fn(
                    "GET",
                    f"/v21.0/{acc_id}/insights?level=adset&date_preset=today&fields=adset_id,spend,impressions,clicks&limit=150",
                    None,
                    manual_token,
                    False,
                )
                if 200 <= sc_it < 300 and isinstance(res_it, dict):
                    for row in (res_it.get("data") or []):
                        if row.get("adset_id"):
                            insights_today[str(row["adset_id"])] = row

            for ad_obj in ads_list:
                ad_id = str(ad_obj.get("id") or "")
                if not ad_id:
                    continue
                upd_iso = str(ad_obj.get("updated_time") or ad_obj.get("created_time") or "")
                upd_ts = _parse_iso_ts(upd_iso)
                if cutoff_ts > 0 and upd_ts > 0 and upd_ts < cutoff_ts:
                    continue

                active_ad_ids_seen.add(ad_id)
                asid = str(ad_obj.get("adset_id") or "")
                cpid = str(ad_obj.get("campaign_id") or "")
                adset_obj = adsets_map.get(asid) or {}
                camp_obj = campaigns_map.get(cpid) or {}
                camp_name = str(camp_obj.get("name") or f"Campanha {cpid}")
                adset_name = str(adset_obj.get("name") or f"Conjunto {asid}")
                meta_name = extract_campaign_metadata(camp_name)

                raw_budget_minor = int(adset_obj.get("daily_budget") or 0) or int(camp_obj.get("daily_budget") or 0)
                budget_usd, budget_native = _to_usd(raw_budget_minor, acc_curr, brl_rate)

                ins3 = insights_3d.get(asid) or {}
                inst = insights_today.get(asid) or {}
                spend_3d_raw = float(ins3.get("spend") or 0.0)
                spend_td_raw = float(inst.get("spend") or 0.0)
                spend_3d_usd = round(spend_3d_raw / brl_rate, 2) if (acc_curr == "BRL" and brl_rate > 0) else round(spend_3d_raw, 2)
                spend_td_usd = round(spend_td_raw / brl_rate, 2) if (acc_curr == "BRL" and brl_rate > 0) else round(spend_td_raw, 2)

                scale_reasons = []
                if budget_usd > scale_budget_usd:
                    scale_reasons.append(f"Orçamento ${budget_usd:.2f}/dia (> ${scale_budget_usd:.2f})")
                if spend_td_usd >= scale_spend_usd:
                    scale_reasons.append(f"Gasto hoje ${spend_td_usd:.2f}")
                elif (spend_3d_usd / 3.0) >= scale_spend_usd:
                    scale_reasons.append(f"Média 3d ${spend_3d_usd / 3.0:.2f}/dia")
                is_scaled = len(scale_reasons) > 0

                cr_info = _extract_creative_summary(ad_obj)
                fb_info = _extract_review_feedback(ad_obj)
                page_id = cr_info.get("page_id") or ""
                page_name = pages_map.get(page_id) or ""
                sib = sibling_counts.get(asid) or {"active": 0, "rejected": 1}

                prev = incidents.get(ad_id)
                is_new_or_changed = (
                    prev is None
                    or prev.get("feedback_signature") != fb_info["feedback_signature"]
                    or prev.get("resolved") is True
                )

                record = {
                    "ad_id": ad_id,
                    "ad_name": str(ad_obj.get("name") or f"Anúncio {ad_id}"),
                    "account_id": acc_id,
                    "account_name": acc_name,
                    "currency": acc_curr,
                    "campaign_id": cpid,
                    "campaign_name": camp_name,
                    "campaign_status": str(camp_obj.get("effective_status") or camp_obj.get("status") or ""),
                    "adset_id": asid,
                    "adset_name": adset_name,
                    "adset_status": str(adset_obj.get("effective_status") or adset_obj.get("status") or ""),
                    "post_id": meta_name["post_id"],
                    "niche": meta_name["niche"],
                    "campaign_type": meta_name["campaign_type"],
                    "status": str(ad_obj.get("status") or ""),
                    "effective_status": str(ad_obj.get("effective_status") or ""),
                    "updated_time": upd_iso,
                    "daily_budget_usd": budget_usd,
                    "daily_budget_native": budget_native,
                    "is_scaled": is_scaled,
                    "scale_reasons": scale_reasons,
                    "spend_today_usd": spend_td_usd,
                    "spend_3d_usd": spend_3d_usd,
                    "ctr": round(float(ins3.get("ctr") or 0.0), 2),
                    "cpm": round(float(ins3.get("cpm") or 0.0), 2),
                    "adset_active_ads": int(sib.get("active") or 0),
                    "adset_rejected_ads": int(sib.get("rejected") or 1),
                    "page_id": page_id,
                    "page_name": page_name,
                    "creative_id": cr_info["creative_id"],
                    "creative_name": cr_info["creative_name"],
                    "bodies": cr_info["bodies"],
                    "titles": cr_info["titles"],
                    "descriptions": cr_info["descriptions"],
                    "links": cr_info["links"],
                    "url_tags": cr_info["url_tags"],
                    "policy_codes": fb_info["policy_codes"],
                    "policy_labels": fb_info["policy_labels"],
                    "feedback_details": fb_info["feedback_details"],
                    "feedback_signature": fb_info["feedback_signature"],
                    "first_seen_at": (prev or {}).get("first_seen_at") or now_ts,
                    "first_seen_iso": (prev or {}).get("first_seen_iso") or _now_iso(now_ts),
                    "last_seen_at": now_ts,
                    "last_seen_iso": _now_iso(now_ts),
                    "times_dropped": int((prev or {}).get("times_dropped") or 0) + (1 if is_new_or_changed else 0),
                    "resolved": False,
                    "ai_analysis": (prev or {}).get("ai_analysis") if not is_new_or_changed else None,
                }
                incidents[ad_id] = record

                if is_new_or_changed:
                    new_incidents.append(record)
                    events.append({
                        "ts": now_ts,
                        "iso": _now_iso(now_ts),
                        "ad_id": ad_id,
                        "ad_name": record["ad_name"],
                        "account_name": acc_name,
                        "campaign_name": camp_name,
                        "adset_name": adset_name,
                        "is_scaled": is_scaled,
                        "daily_budget_usd": budget_usd,
                        "effective_status": record["effective_status"],
                        "policy_codes": record["policy_codes"],
                    })

        # Marca como resolvidos os que saíram de DISAPPROVED/WITH_ISSUES nas contas varridas sem erro
        error_acc_ids = {e["account_id"] for e in errors_by_account}
        scanned_ok_acc_ids = {a.get("id") for a in target_accounts[:scanned_accounts] if a.get("id") not in error_acc_ids}
        if not partial_due_to_quota:
            for ad_id, inc in incidents.items():
                if inc.get("account_id") in scanned_ok_acc_ids and ad_id not in active_ad_ids_seen:
                    inc["resolved"] = True

        # Auto-análise Gemini nas top escaladas recém-caídas (máximo 3 por ciclo para não gastar cota)
        if cfg.get("auto_analyze_scaled", True) and new_incidents:
            to_auto_ai = sorted(
                [x for x in new_incidents if x.get("is_scaled") or len(new_incidents) <= 2],
                key=lambda x: (bool(x.get("is_scaled")), float(x.get("daily_budget_usd") or 0)),
                reverse=True,
            )[:3]
            for target_inc in to_auto_ai:
                ai_res = analyze_incident_with_gemini(target_inc, incidents, api_key=gemini_key)
                target_inc["ai_analysis"] = ai_res
                incidents[target_inc["ad_id"]] = target_inc

        alert_res = {"sent": False}
        if new_incidents and mode == "cron":
            alert_res = dispatch_sentinel_alerts(cfg, new_incidents, test_mode=False)

        active_items = [x for x in incidents.values() if not x.get("resolved")]
        scaled_active = [x for x in active_items if x.get("is_scaled")]
        summary = {
            "accounts_total_eligible": len(target_accounts),
            "accounts_scanned": scanned_accounts,
            "partial_due_to_quota": partial_due_to_quota,
            "active_rejected_count": len(active_items),
            "scaled_rejected_count": len(scaled_active),
            "new_detected_count": len(new_incidents),
            "historical_total_count": len(incidents),
            "errors_count": len(errors_by_account),
        }

        st["incidents"] = incidents
        st["events"] = events
        st["last_scan_at"] = now_ts
        st["last_scan_iso"] = _now_iso(now_ts)
        st["last_scan_mode"] = mode
        st["last_scan_summary"] = summary
        st["last_scan_error"] = ""
        save_sentinel_state(st, local_path, env_vars=env_vars, get_graph_token_fn=get_graph_token_fn)

        return {
            "success": True,
            "summary": summary,
            "new_detected": len(new_incidents),
            "alert_result": alert_res,
            "errors_by_account": errors_by_account[:5],
            "state": build_public_state_response(st, is_admin=is_admin),
        }
    finally:
        SENTINEL_SCAN_IN_FLIGHT.release()


def build_public_state_response(st, is_admin=False):
    incidents_map = st.get("incidents") or {}
    items = list(incidents_map.values())
    items.sort(
        key=lambda x: (
            0 if not x.get("resolved") else 1,
            0 if x.get("is_scaled") else 1,
            -float(x.get("daily_budget_usd") or 0.0),
            -float(x.get("last_seen_at") or 0.0),
        )
    )
    active_items = [x for x in items if not x.get("resolved")]
    scaled_active = [x for x in active_items if x.get("is_scaled")]
    patterns = _compute_recurrence_patterns(incidents_map)

    return {
        "success": True,
        "config": get_public_sentinel_config(st.get("config"), is_admin=is_admin),
        "last_scan_at": float(st.get("last_scan_at") or 0.0),
        "last_scan_iso": st.get("last_scan_iso") or "",
        "last_scan_mode": st.get("last_scan_mode") or "",
        "last_scan_summary": st.get("last_scan_summary") or {},
        "last_scan_error": st.get("last_scan_error") or "",
        "last_global_ai": st.get("last_global_ai"),
        "kpis": {
            "active_rejected": len(active_items),
            "scaled_at_risk": len(scaled_active),
            "recurring_posts": sum(1 for p in (patterns.get("top_posts") or []) if p.get("total", 0) >= 2),
            "recurring_pages": sum(1 for p in (patterns.get("top_pages") or []) if p.get("total", 0) >= 2),
            "ai_analyzed": sum(1 for x in active_items if x.get("ai_analysis")),
            "total_history": len(items),
        },
        "patterns": patterns,
        "incidents": items,
        "recent_events": list(reversed((st.get("events") or [])[-60:])),
    }
