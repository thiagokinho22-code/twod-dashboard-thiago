"""
Sentinela 24h — Projeto Base de Analise de Rejeicoes & Campanhas Escaladas (TwoD Hub)

Modos de uso:
1) Varredura unica local direto na Meta API + Gemini IA + Telegram:
   python sentinela_24h.py --once

2) Vigia continuo 24/7 no Windows/VPS (padrao a cada 15 min):
   python sentinela_24h.py --loop --interval 900

3) Acordar / disparar o Render em nuvem via rota /api/sentinel/cron:
   python sentinela_24h.py --cron-url "https://SEU-SERVICO.onrender.com/api/sentinel/cron?key=SUA_CHAVE" --once
"""

import os
import sys
import json
import time
import argparse
import urllib.request

ROOT_DIR = os.path.abspath(os.path.join(os.path.dirname(__file__), "..", ".."))
BACKEND_DIR = os.path.join(ROOT_DIR, "backend")
if BACKEND_DIR not in sys.path:
    sys.path.insert(0, BACKEND_DIR)

import server as hub_server  # noqa: E402
import sentinel_engine       # noqa: E402


LOCAL_STATE_PATH = os.path.join(BACKEND_DIR, ".sentinel_state.json")


def print_console_report(res):
    if not res or not res.get("success"):
        print(f"[ERRO] {res.get('error') if isinstance(res, dict) else res}")
        return
    if res.get("skipped_recent"):
        print(f"[INFO] Varredura recente ja feita em {res.get('last_scan_iso')}. Use --force para forcar.")
        return

    sm = res.get("summary") or {}
    st = res.get("state") or {}
    kpis = st.get("kpis") or {}
    print("\n" + "=" * 72)
    print(f"SENTINELA TWOD HUB | {st.get('last_scan_iso') or time.strftime('%Y-%m-%d %H:%M:%S')}")
    print(
        f"Contas: {sm.get('accounts_scanned', 0)}/{sm.get('accounts_total_eligible', 0)} | "
        f"Escaladas caindo: {kpis.get('scaled_at_risk', 0)} | "
        f"Rejeitados ativos: {kpis.get('active_rejected', 0)} | "
        f"Novos: {res.get('new_detected', 0)}"
    )
    print("=" * 72)

    active = [x for x in (st.get("incidents") or []) if not x.get("resolved")]
    for idx, inc in enumerate(active[:15], start=1):
        scale_lbl = f"[ESCALADA ${inc.get('daily_budget_usd', 0):.2f}/dia]" if inc.get("is_scaled") else f"[${inc.get('daily_budget_usd', 0):.2f}/dia]"
        pol = ", ".join(inc.get("policy_codes") or [inc.get("effective_status") or "DISAPPROVED"])
        print(f"\n{idx}. {scale_lbl} {inc.get('account_name')} | {inc.get('effective_status')}")
        print(f"   Campanha : {inc.get('campaign_name')}")
        print(f"   Conjunto : {inc.get('adset_name')} | Anuncio: {inc.get('ad_name')} | Ativos no conj: {inc.get('adset_active_ads', 0)}")
        print(f"   Motivo   : {pol} | Pagina: {inc.get('page_name') or inc.get('page_id') or '-'}")
        ai = inc.get("ai_analysis")
        if isinstance(ai, dict) and ai.get("verdict"):
            print(f"   IA ({ai.get('source', '')}): {ai.get('verdict')} -> {ai.get('summary')}")
    print("\n" + "=" * 72)


def trigger_remote_cron(cron_url):
    req = urllib.request.Request(cron_url, method="GET")
    with urllib.request.urlopen(req, timeout=90) as resp:
        raw = resp.read().decode("utf-8", errors="replace")
        return json.loads(raw)


def run_once_local(force=False, deep=True):
    env_vars = hub_server.load_env_vars()
    return sentinel_engine.run_sentinel_scan(
        local_path=LOCAL_STATE_PATH,
        env_vars=env_vars,
        graph_fn=hub_server._execute_meta_graph_request,
        get_guard_state_fn=hub_server._get_sentinel_guard_snapshot,
        get_graph_token_fn=hub_server.get_graph_access_token,
        mode="cron" if not force else "manual",
        deep=deep,
        force=force,
        is_admin=True,
    )


def main():
    parser = argparse.ArgumentParser(description="Sentinela 24h - Monitor de Rejeicoes e Campanhas Escaladas Meta Ads")
    parser.add_argument("--once", action="store_true", help="Executa 1 varredura e encerra")
    parser.add_argument("--loop", action="store_true", help="Executa em loop continuo 24/7")
    parser.add_argument("--interval", type=int, default=900, help="Intervalo em segundos no modo --loop (padrao: 900s = 15min)")
    parser.add_argument("--force", action="store_true", help="Forca varredura ignorando intervalo minimo")
    parser.add_argument("--cron-url", type=str, default="", help="URL remota /api/sentinel/cron?key=... do Render")
    args = parser.parse_args()

    if not args.loop:
        args.once = True

    while True:
        try:
            if args.cron_url:
                res = trigger_remote_cron(args.cron_url)
            else:
                res = run_once_local(force=args.force, deep=True)
            print_console_report(res)
        except KeyboardInterrupt:
            print("\nSentinela encerrado pelo usuario.")
            break
        except Exception as exc:
            print(f"[ERRO] {exc}")

        if args.once and not args.loop:
            break
        time.sleep(max(120, args.interval))


if __name__ == "__main__":
    main()
