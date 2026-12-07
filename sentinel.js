// ========================================================
// SENTINELA 24H — ANÁLISE DE REJEIÇÕES & CAMPANHAS ESCALADAS
// ========================================================

const sentinelUiState = {
    data: null,
    scanning: false,
    analyzingGlobal: false,
    analyzingAdIds: {},
    filters: {
        onlyScaled: false,
        onlyRecurring: false,
        onlyDisapproved: false,
        showResolved: false,
        accountId: 'all',
        search: ''
    },
    configOpen: false,
    pollTimerId: null
};

function _sentEsc(str) {
    if (typeof window.escHtml === 'function') return window.escHtml(str);
    return String(str || '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

function _sentHeaders(extra = {}) {
    const h = { ...extra };
    const tok = (typeof getMetaToken === 'function' ? getMetaToken() : (window.metaState?.token || '')) || '';
    if (tok) h['X-Meta-Token'] = tok;
    return h;
}

function setSentinelStatusBanner(msg, tone = 'info') {
    const el = document.getElementById('sentinel-status-banner');
    if (!el) return;
    if (!msg) {
        el.classList.add('twod-hidden');
        el.innerHTML = '';
        return;
    }
    el.classList.remove('twod-hidden');
    el.className = `sentinel-status-banner tone-${tone}`;
    el.innerHTML = msg;
}

function getSentinelCronBaseUrl() {
    const rawBase = (typeof API_BASE_URL === 'string' && API_BASE_URL.trim())
        ? API_BASE_URL
        : ((typeof window.API_BASE_URL === 'string' && window.API_BASE_URL.trim()) ? window.API_BASE_URL : window.location.origin);
    return `${rawBase.trim().replace(/\/+$/, '')}/api/sentinel/cron`;
}

function generateSentinelCronKey() {
    const input = document.getElementById('sentinel-cfg-cron-key');
    if (!input) return;
    const chars = 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789';
    const bytes = new Uint8Array(24);
    if (window.crypto && typeof window.crypto.getRandomValues === 'function') {
        window.crypto.getRandomValues(bytes);
    } else {
        for (let i = 0; i < bytes.length; i++) bytes[i] = Math.floor(Math.random() * 256);
    }
    let out = 'twod_';
    for (let i = 0; i < bytes.length; i++) {
        out += chars[bytes[i] % chars.length];
    }
    input.value = out;
    updateSentinelCronUrlPreview();
}

function updateSentinelCronUrlPreview() {
    const outEl = document.getElementById('sentinel-cron-url-preview');
    if (!outEl) return;
    const keyInput = document.getElementById('sentinel-cfg-cron-key')?.value?.trim() || '';
    const base = getSentinelCronBaseUrl();
    if (keyInput) {
        outEl.textContent = `${base}?key=${keyInput}`;
    } else if (sentinelUiState.data?.config?.has_cron_key) {
        outEl.textContent = `${base}?key=SUA_CHAVE_SALVA`;
    } else {
        outEl.textContent = `${base}?key=DEFINA_UMA_CHAVE_ABAIXO`;
    }
}

async function copySentinelCronUrl() {
    const el = document.getElementById('sentinel-cron-url-preview');
    const urlTxt = (el?.textContent || '').trim();
    if (!urlTxt || urlTxt.includes('DEFINA_UMA_CHAVE_ABAIXO')) {
        alert('Defina ou gere uma Chave Secreta do Cron e salve a configuração primeiro.');
        return;
    }
    try {
        await navigator.clipboard.writeText(urlTxt);
        setSentinelStatusBanner('✅ URL do Cron 24h copiada! Cole no cron-job.org ou UptimeRobot (GET a cada 10 ou 15 min).', 'success');
    } catch (_) {
        prompt('Copie a URL do Cron 24h abaixo:', urlTxt);
    }
}

function toggleSentinelConfigPanel() {
    const body = document.getElementById('sentinel-config-body');
    const btn = document.getElementById('btn-sentinel-cfg-toggle');
    sentinelUiState.configOpen = !sentinelUiState.configOpen;
    if (body) body.classList.toggle('twod-hidden', !sentinelUiState.configOpen);
    if (btn) btn.textContent = sentinelUiState.configOpen ? 'Recolher Config 24h' : '⚙️ Configurar 24h & WhatsApp';
}

async function loadSentinelState(silent = false) {
    try {
        const resp = await apiFetch('/api/sentinel/state');
        const data = await resp.json();
        if (!resp.ok || !data.success) {
            if (!silent) setSentinelStatusBanner(`❌ Erro ao carregar Sentinela: ${_sentEsc(data.error || resp.status)}`, 'error');
            return;
        }
        sentinelUiState.data = data;
        renderSentinelAll();
    } catch (e) {
        if (!silent) setSentinelStatusBanner(`❌ Falha de rede ao consultar Sentinela: ${_sentEsc(e.message)}`, 'error');
    }
}

async function runSentinelScanFromUI() {
    if (sentinelUiState.scanning) return;
    sentinelUiState.scanning = true;
    const btn = document.getElementById('btn-sentinel-scan-now');
    if (btn) {
        btn.disabled = true;
        btn.textContent = '⏳ Varrendo contas na Meta...';
    }
    setSentinelStatusBanner('🔍 Consultando anúncios rejeitados (<code>DISAPPROVED</code> / <code>WITH_ISSUES</code>), orçamentos escalados e histórico de quedas...', 'info');

    try {
        const scanAcc = document.getElementById('sentinel-scan-account-select')?.value || 'all';
        const body = {
            deep: true,
            account_ids: scanAcc !== 'all' ? [scanAcc] : null
        };
        const resp = await apiFetch('/api/sentinel/scan', {
            method: 'POST',
            headers: _sentHeaders({ 'Content-Type': 'application/json' }),
            body: JSON.stringify(body)
        });
        const data = await resp.json();
        if (!resp.ok || !data.success) {
            setSentinelStatusBanner(`⚠️ ${_sentEsc(data.error || `Erro HTTP ${resp.status}`)}`, resp.status === 429 ? 'warn' : 'error');
            return;
        }
        if (data.state) {
            sentinelUiState.data = data.state;
        }
        const sm = data.summary || {};
        const warnPartial = sm.partial_due_to_quota ? ' (interrompido parcialmente para preservar cota da Meta)' : '';
        setSentinelStatusBanner(
            `✅ Varredura concluída: <strong>${sm.accounts_scanned || 0}</strong> conta(s) checadas • ` +
            `<strong>${sm.scaled_rejected_count || 0}</strong> queda(s) em escaladas • ` +
            `<strong>${sm.active_rejected_count || 0}</strong> rejeições ativas • ` +
            `<strong>${sm.new_detected_count || 0}</strong> nova(s)${_sentEsc(warnPartial)}.`,
            (sm.scaled_rejected_count || 0) > 0 ? 'warn' : 'success'
        );
        renderSentinelAll();
    } catch (e) {
        setSentinelStatusBanner(`❌ Erro na varredura: ${_sentEsc(e.message)}`, 'error');
    } finally {
        sentinelUiState.scanning = false;
        if (btn) {
            btn.disabled = false;
            btn.textContent = '🔍 Varrer Contas Agora';
        }
    }
}

async function analyzeSentinelIncident(adId) {
    if (!adId || sentinelUiState.analyzingAdIds[adId]) return;
    sentinelUiState.analyzingAdIds[adId] = true;
    renderSentinelIncidents();

    try {
        const inlineKey = document.getElementById('studio-gemini-key-inline')?.value?.trim() || '';
        const resp = await apiFetch('/api/sentinel/analyze', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ ad_id: adId, gemini_api_key: inlineKey })
        });
        const data = await resp.json();
        if (!resp.ok || !data.success) {
            alert(`Erro ao analisar anúncio com IA: ${data.error || resp.status}`);
            return;
        }
        if (data.state) sentinelUiState.data = data.state;
        renderSentinelAll();
    } catch (e) {
        alert(`Falha ao analisar com IA: ${e.message}`);
    } finally {
        delete sentinelUiState.analyzingAdIds[adId];
        renderSentinelIncidents();
    }
}

async function analyzeSentinelGlobal() {
    if (sentinelUiState.analyzingGlobal) return;
    sentinelUiState.analyzingGlobal = true;
    const btn = document.getElementById('btn-sentinel-global-ai');
    if (btn) {
        btn.disabled = true;
        btn.textContent = '⏳ Analisando padrões com IA...';
    }
    try {
        const inlineKey = document.getElementById('studio-gemini-key-inline')?.value?.trim() || '';
        const resp = await apiFetch('/api/sentinel/analyze', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ mode: 'global', gemini_api_key: inlineKey })
        });
        const data = await resp.json();
        if (!resp.ok || !data.success) {
            setSentinelStatusBanner(`❌ Erro na análise global da IA: ${_sentEsc(data.error || resp.status)}`, 'error');
            return;
        }
        if (data.state) sentinelUiState.data = data.state;
        renderSentinelAll();
    } catch (e) {
        setSentinelStatusBanner(`❌ Falha ao consultar Gemini: ${_sentEsc(e.message)}`, 'error');
    } finally {
        sentinelUiState.analyzingGlobal = false;
        if (btn) {
            btn.disabled = false;
            btn.textContent = '🧠 Diagnóstico Geral IA';
        }
    }
}

async function saveSentinelConfigFromUI() {
    const payload = {
        scale_budget_usd: Number(document.getElementById('sentinel-cfg-scale-budget')?.value || 1.25),
        scale_daily_spend_usd: Number(document.getElementById('sentinel-cfg-scale-spend')?.value || 3.0),
        lookback_days: Number(document.getElementById('sentinel-cfg-lookback')?.value || 14),
        cron_interval_minutes: Number(document.getElementById('sentinel-cfg-interval')?.value || 15),
        auto_analyze_scaled: Boolean(document.getElementById('sentinel-cfg-auto-ai')?.checked),
        auto_alert_enabled: Boolean(document.getElementById('sentinel-cfg-auto-alert')?.checked),
        alert_only_scaled_on_cron: Boolean(document.getElementById('sentinel-cfg-alert-scaled-only')?.checked),
        wa_template_has_param: Boolean(document.getElementById('sentinel-cfg-wa-tpl-param')?.checked),
    };
    const waPhoneId = document.getElementById('sentinel-cfg-wa-phone-id')?.value?.trim() || '';
    const waTok = document.getElementById('sentinel-cfg-wa-token')?.value?.trim() || '';
    const waTo = document.getElementById('sentinel-cfg-wa-to')?.value?.trim() || '';
    const waTplEl = document.getElementById('sentinel-cfg-wa-tpl-name');
    const waTplLang = document.getElementById('sentinel-cfg-wa-tpl-lang')?.value?.trim() || 'pt_BR';
    if (waPhoneId) payload.wa_phone_number_id = waPhoneId;
    if (waTok) payload.wa_access_token = waTok;
    if (waTo) payload.wa_to_phone = waTo;
    if (waTplEl) payload.wa_template_name = waTplEl.value.trim();
    if (waTplLang) payload.wa_template_lang = waTplLang;

    const tgTok = document.getElementById('sentinel-cfg-tg-token')?.value?.trim() || '';
    const tgChat = document.getElementById('sentinel-cfg-tg-chat')?.value?.trim() || '';
    const whUrl = document.getElementById('sentinel-cfg-webhook')?.value?.trim() || '';
    const cronKey = document.getElementById('sentinel-cfg-cron-key')?.value?.trim() || '';
    if (tgTok) payload.telegram_bot_token = tgTok;
    if (tgChat) payload.telegram_chat_id = tgChat;
    if (whUrl) payload.webhook_url = whUrl;
    if (cronKey) payload.cron_key = cronKey;

    try {
        const resp = await apiFetch('/api/sentinel/config', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(payload)
        });
        const data = await resp.json();
        if (!resp.ok || !data.success) {
            setSentinelStatusBanner(`❌ Erro ao salvar config: ${_sentEsc(data.error || resp.status)}`, 'error');
            return;
        }
        if (data.state) sentinelUiState.data = data.state;
        setSentinelStatusBanner('✅ Configurações do Sentinela 24h salvas (para fixar no Render após reinícios, salve também <code>SENTINEL_CRON_KEY</code>, <code>SENTINEL_WA_PHONE_NUMBER_ID</code>, <code>SENTINEL_WA_ACCESS_TOKEN</code> e <code>SENTINEL_WA_TO_PHONE</code> nas Env Vars do Render).', 'success');
        renderSentinelAll();
    } catch (e) {
        setSentinelStatusBanner(`❌ Erro ao salvar config: ${_sentEsc(e.message)}`, 'error');
    }
}

async function testSentinelAlertFromUI() {
    try {
        const resp = await apiFetch('/api/sentinel/test-alert', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: '{}'
        });
        const data = await resp.json();
        if (!resp.ok || !data.success) {
            setSentinelStatusBanner(`⚠️ Teste de alerta falhou: ${_sentEsc(data.error || JSON.stringify(data.channels || {}))}`, 'warn');
            return;
        }
        setSentinelStatusBanner('✅ Mensagem de teste enviada! Confira seu WhatsApp (ou Telegram/Webhook) agora.', 'success');
    } catch (e) {
        setSentinelStatusBanner(`❌ Erro ao testar alerta: ${_sentEsc(e.message)}`, 'error');
    }
}

async function clearSentinelHistory(clearAll = false) {
    const msg = clearAll
        ? 'Limpar TODO o histórico de quedas/reincidências do Sentinela?'
        : 'Remover da lista os anúncios já resolvidos/aprovados?';
    if (!confirm(msg)) return;
    try {
        const resp = await apiFetch('/api/sentinel/clear-resolved', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ all: Boolean(clearAll) })
        });
        const data = await resp.json();
        if (data.success && data.state) {
            sentinelUiState.data = data.state;
            renderSentinelAll();
        }
    } catch (e) {
        alert('Erro ao limpar histórico: ' + e.message);
    }
}

function openSentinelIncidentInDuplicator(accountId, postId) {
    if (typeof window.switchTab === 'function') {
        window.switchTab('duplicador');
    }
    setTimeout(async () => {
        const selAcc = document.getElementById('select-meta-account');
        if (selAcc && accountId && Array.from(selAcc.options).some(o => o.value === accountId)) {
            if (selAcc.value !== accountId) {
                selAcc.value = accountId;
                if (typeof window.onMetaAccountSelected === 'function') {
                    await window.onMetaAccountSelected();
                }
            }
        }
        const searchCamp = document.getElementById('search-meta-campaign');
        if (searchCamp && postId) {
            searchCamp.value = postId;
            if (typeof window.filterMetaCampaigns === 'function') {
                window.filterMetaCampaigns();
            }
        }
    }, 120);
}

function onSentinelFilterChanged() {
    sentinelUiState.filters.onlyScaled = Boolean(document.getElementById('sentinel-flt-scaled')?.checked);
    sentinelUiState.filters.onlyRecurring = Boolean(document.getElementById('sentinel-flt-recurring')?.checked);
    sentinelUiState.filters.onlyDisapproved = Boolean(document.getElementById('sentinel-flt-disapproved')?.checked);
    sentinelUiState.filters.showResolved = Boolean(document.getElementById('sentinel-flt-resolved')?.checked);
    sentinelUiState.filters.accountId = document.getElementById('sentinel-flt-account')?.value || 'all';
    sentinelUiState.filters.search = (document.getElementById('sentinel-flt-search')?.value || '').trim().toLowerCase();
    renderSentinelIncidents();
}

function renderSentinelAll() {
    const st = sentinelUiState.data;
    if (!st) return;

    const kpis = st.kpis || {};
    const elScaled = document.getElementById('sentinel-kpi-scaled');
    const elActive = document.getElementById('sentinel-kpi-active');
    const elRecur = document.getElementById('sentinel-kpi-recurring');
    const elAi = document.getElementById('sentinel-kpi-ai');
    const elLast = document.getElementById('sentinel-last-scan-label');

    if (elScaled) elScaled.textContent = String(kpis.scaled_at_risk ?? 0);
    if (elActive) elActive.textContent = String(kpis.active_rejected ?? 0);
    if (elRecur) elRecur.textContent = `${kpis.recurring_posts ?? 0} posts / ${kpis.recurring_pages ?? 0} págs`;
    if (elAi) elAi.textContent = String(kpis.ai_analyzed ?? 0);
    if (elLast) {
        elLast.textContent = st.last_scan_iso
            ? `Última varredura (${st.last_scan_mode || 'manual'}): ${st.last_scan_iso}`
            : 'Nenhuma varredura executada ainda — clique em "Varrer Contas Agora"';
    }

    // Popula campos de configuração (Admin)
    const cfg = st.config || {};
    const setVal = (id, v) => { const el = document.getElementById(id); if (el && v !== undefined) el.value = v; };
    const setChk = (id, v) => { const el = document.getElementById(id); if (el) el.checked = Boolean(v); };
    setVal('sentinel-cfg-scale-budget', cfg.scale_budget_usd ?? 1.25);
    setVal('sentinel-cfg-scale-spend', cfg.scale_daily_spend_usd ?? 3.0);
    setVal('sentinel-cfg-lookback', cfg.lookback_days ?? 14);
    setVal('sentinel-cfg-interval', cfg.cron_interval_minutes ?? 15);
    setChk('sentinel-cfg-auto-ai', cfg.auto_analyze_scaled);
    setChk('sentinel-cfg-auto-alert', cfg.auto_alert_enabled);
    setChk('sentinel-cfg-alert-scaled-only', cfg.alert_only_scaled_on_cron);
    setChk('sentinel-cfg-wa-tpl-param', cfg.wa_template_has_param !== false);
    if (cfg.wa_phone_number_id && !String(cfg.wa_phone_number_id).includes('*')) {
        setVal('sentinel-cfg-wa-phone-id', cfg.wa_phone_number_id);
    }
    if (cfg.wa_to_phone && !String(cfg.wa_to_phone).includes('*')) {
        setVal('sentinel-cfg-wa-to', cfg.wa_to_phone);
    }
    setVal('sentinel-cfg-wa-tpl-name', cfg.wa_template_name ?? '');
    setVal('sentinel-cfg-wa-tpl-lang', cfg.wa_template_lang || 'pt_BR');
    if (cfg.telegram_chat_id && !String(cfg.telegram_chat_id).includes('*')) {
        setVal('sentinel-cfg-tg-chat', cfg.telegram_chat_id);
    }
    const tgBadge = document.getElementById('sentinel-tg-status-pill');
    if (tgBadge) {
        const hasWa = Boolean(cfg.has_wa_token && cfg.wa_phone_number_id && cfg.wa_to_phone);
        const hasTg = Boolean(cfg.has_telegram_token);
        const hasWh = Boolean(cfg.has_webhook_url);
        const activeList = [];
        if (hasWa) activeList.push('💬 WhatsApp Oficial');
        if (hasTg) activeList.push('📲 Telegram');
        if (hasWh) activeList.push('🔔 Webhook');
        tgBadge.textContent = activeList.length ? `${activeList.join(' + ')} Ativo` : '🔕 Alerta não configurado';
        tgBadge.className = `studio-mini-badge ${activeList.length ? 'ok' : 'muted'}`;
    }
    const adminCfgWrap = document.getElementById('sentinel-admin-cfg-wrap');
    if (adminCfgWrap && typeof window.currentUser !== 'undefined' && window.currentUser) {
        adminCfgWrap.classList.toggle('twod-hidden', window.currentUser.role !== 'Administrador');
    }
    updateSentinelCronUrlPreview();

    // Popula dropdowns de contas
    const accMap = new Map();
    (window.metaState?.accounts || []).forEach(a => { if (a?.id) accMap.set(a.id, a.name || a.id); });
    (st.incidents || []).forEach(x => { if (x?.account_id) accMap.set(x.account_id, x.account_name || x.account_id); });

    const scanSel = document.getElementById('sentinel-scan-account-select');
    if (scanSel) {
        const cur = scanSel.value || 'all';
        scanSel.innerHTML = '<option value="all">🌐 Todas as Contas Ativas</option>' +
            Array.from(accMap.entries()).map(([id, name]) => `<option value="${_sentEsc(id)}">${_sentEsc(name)}</option>`).join('');
        if (cur === 'all' || accMap.has(cur)) scanSel.value = cur;
    }
    const fltSel = document.getElementById('sentinel-flt-account');
    if (fltSel) {
        const curF = fltSel.value || 'all';
        fltSel.innerHTML = '<option value="all">Todas as contas</option>' +
            Array.from(accMap.entries()).map(([id, name]) => `<option value="${_sentEsc(id)}">${_sentEsc(name)}</option>`).join('');
        if (curF === 'all' || accMap.has(curF)) fltSel.value = curF;
    }

    renderSentinelPatterns();
    renderSentinelGlobalAi();
    renderSentinelIncidents();
}

function renderSentinelPatterns() {
    const el = document.getElementById('sentinel-patterns-grid');
    if (!el) return;
    const pat = sentinelUiState.data?.patterns || {};

    const renderList = (rows, emptyTxt) => {
        if (!Array.isArray(rows) || rows.length === 0) {
            return `<div class="text-muted" style="font-size:11.5px;">${_sentEsc(emptyTxt)}</div>`;
        }
        return rows.slice(0, 5).map(r => `
            <div class="sentinel-pat-row">
                <span class="sentinel-pat-name" title="${_sentEsc(r.label)}">${_sentEsc(r.label)}</span>
                <span class="sentinel-pat-badges">
                    ${r.scaled_count > 0 ? `<span class="studio-mini-badge warn">🔥 ${r.scaled_count} esc.</span>` : ''}
                    <span class="studio-mini-badge ${r.total >= 2 ? 'err' : 'muted'}">${r.total}x</span>
                </span>
            </div>
        `).join('');
    };

    el.innerHTML = `
        <div class="sentinel-pat-box">
            <h4>🎯 Posts / Nichos que Mais Caem</h4>
            ${renderList(pat.top_posts, 'Nenhuma reincidência de Post.')}
        </div>
        <div class="sentinel-pat-box">
            <h4>📄 Páginas do Facebook Mais Atingidas</h4>
            ${renderList(pat.top_pages, 'Nenhuma página registrada.')}
        </div>
        <div class="sentinel-pat-box">
            <h4>🎬 Criativos (01..06) Mais Rejeitados</h4>
            ${renderList(pat.top_creatives, 'Nenhum criativo listado.')}
        </div>
        <div class="sentinel-pat-box">
            <h4>⚖️ Motivos de Política Meta</h4>
            ${renderList(pat.top_policies, 'Sem motivos registrados.')}
        </div>
    `;
}

function renderSentinelGlobalAi() {
    const el = document.getElementById('sentinel-global-ai-box');
    if (!el) return;
    const g = sentinelUiState.data?.last_global_ai;
    if (!g || !g.summary) {
        el.classList.add('twod-hidden');
        el.innerHTML = '';
        return;
    }
    el.classList.remove('twod-hidden');
    const stepsHtml = (Array.isArray(g.priority_plan) ? g.priority_plan : [])
        .map(s => `<li>${_sentEsc(s)}</li>`).join('');
    el.innerHTML = `
        <div class="sentinel-ai-head">
            <strong>🧠 Resumo Executivo Gemini (${_sentEsc(g.source || 'IA')})</strong>
            <span class="text-muted" style="font-size:11px;">${_sentEsc(g.analyzed_at || '')}</span>
        </div>
        <div style="font-size:13px; font-weight:600; color:#f8fafc; margin-top:4px;">${_sentEsc(g.summary)}</div>
        ${g.patterns_insight ? `<div style="font-size:12px; color:#cbd5e1; margin-top:4px;">${_sentEsc(g.patterns_insight)}</div>` : ''}
        ${stepsHtml ? `<ul class="sentinel-ai-list">${stepsHtml}</ul>` : ''}
    `;
}

function renderSentinelIncidents() {
    const listEl = document.getElementById('sentinel-incidents-list');
    if (!listEl) return;
    const all = sentinelUiState.data?.incidents || [];
    const f = sentinelUiState.filters;

    const postFreq = {};
    const pageFreq = {};
    all.forEach(x => {
        if (x.post_id) postFreq[x.post_id] = (postFreq[x.post_id] || 0) + 1;
        if (x.page_id) pageFreq[x.page_id] = (pageFreq[x.page_id] || 0) + 1;
    });

    const filtered = all.filter(it => {
        if (!f.showResolved && it.resolved) return false;
        if (f.onlyScaled && !it.is_scaled) return false;
        if (f.onlyDisapproved && String(it.effective_status || '').toUpperCase() !== 'DISAPPROVED') return false;
        if (f.onlyRecurring) {
            const pr = it.post_id ? (postFreq[it.post_id] || 0) : 0;
            const pgr = it.page_id ? (pageFreq[it.page_id] || 0) : 0;
            if (pr < 2 && pgr < 2 && (it.times_dropped || 1) < 2) return false;
        }
        if (f.accountId !== 'all' && it.account_id !== f.accountId) return false;
        if (f.search) {
            const hay = `${it.account_name} ${it.campaign_name} ${it.adset_name} ${it.ad_name} ${it.post_id} ${it.niche} ${it.page_name} ${(it.policy_codes || []).join(' ')} ${(it.feedback_details || []).join(' ')}`.toLowerCase();
            if (!hay.includes(f.search)) return false;
        }
        return true;
    });

    if (filtered.length === 0) {
        listEl.innerHTML = `<div class="panel-card" style="text-align:center; padding:26px; color:var(--text-muted);">
            ${all.length === 0
                ? '🛡️ Nenhum anúncio rejeitado ou com problema registrado ainda. Clique em <strong>🔍 Varrer Contas Agora</strong> para inspecionar suas contas na Meta.'
                : '🔎 Nenhum incidente encontrado com os filtros atuais.'}
        </div>`;
        return;
    }

    const verdictStyleMap = {
        TROCAR_CRIATIVO: { cls: 'warn', label: '🎬 Trocar Criativo' },
        REDUZIR_ORCAMENTO: { cls: 'err', label: '📉 Reduzir Orçamento / Segurar Escala' },
        REINICIAR_CAMPANHA: { cls: 'err', label: '🔄 Reiniciar em Conjunto Limpo ($1)' },
        TROCAR_PAGINA: { cls: 'err', label: '📄 Trocar Página do Facebook' },
        REVISAR_COPY_URL: { cls: 'warn', label: '✍️ Revisar Copy / URL / Presell' },
        PAUSAR_AGORA: { cls: 'err', label: '⏸️ Pausar Imediatamente' },
        MANTER: { cls: 'ok', label: '✅ Manter e Monitorar' },
    };

    listEl.innerHTML = filtered.map(inc => {
        const isAnalyzing = Boolean(sentinelUiState.analyzingAdIds[inc.ad_id]);
        const isDis = String(inc.effective_status || '').toUpperCase() === 'DISAPPROVED';
        const pCount = inc.post_id ? (postFreq[inc.post_id] || 1) : 1;
        const pgCount = inc.page_id ? (pageFreq[inc.page_id] || 1) : 1;
        const recMax = Math.max(pCount, pgCount, inc.times_dropped || 1);

        const ai = inc.ai_analysis;
        let aiHtml = '';
        if (ai && ai.summary) {
            const vm = verdictStyleMap[ai.verdict] || { cls: 'info', label: ai.verdict || 'Recomendação IA' };
            const actList = (Array.isArray(ai.recommended_actions) ? ai.recommended_actions : [])
                .map(a => `<li>${_sentEsc(a)}</li>`).join('');
            const copyBox = ai.safe_copy_suggestion
                ? `<div class="sentinel-safe-copy"><strong>✍️ Sugestão segura de copy:</strong> ${_sentEsc(ai.safe_copy_suggestion)}</div>`
                : '';
            aiHtml = `
                <div class="sentinel-inc-ai">
                    <div class="sentinel-inc-ai-top">
                        <span class="sentinel-verdict-pill tone-${vm.cls}">${_sentEsc(vm.label)}</span>
                        <span class="studio-mini-badge muted">${_sentEsc(ai.root_cause_category || '')}</span>
                        <span class="text-muted" style="font-size:11px; margin-left:auto;">${_sentEsc(ai.source || 'IA')} • ${_sentEsc(ai.analyzed_at || '')}</span>
                    </div>
                    <div style="font-size:12.5px; font-weight:600; color:#f8fafc; margin-top:6px;">${_sentEsc(ai.summary)}</div>
                    ${ai.why_dropping ? `<div style="font-size:11.5px; color:#cbd5e1; margin-top:4px;">${_sentEsc(ai.why_dropping)}</div>` : ''}
                    ${actList ? `<ul class="sentinel-ai-list">${actList}</ul>` : ''}
                    ${copyBox}
                </div>
            `;
        }

        const polBadges = (inc.policy_codes || []).map(c =>
            `<span class="studio-mini-badge err">${_sentEsc(c)}</span>`
        ).join('');
        const fbTxt = (inc.feedback_details || []).slice(0, 3).map(d => `<div>• ${_sentEsc(d)}</div>`).join('');
        const bodyPreview = (inc.bodies && inc.bodies[0]) ? inc.bodies[0] : '';
        const titlePreview = (inc.titles && inc.titles[0]) ? inc.titles[0] : '';
        const linkPreview = (inc.links && inc.links[0]) ? inc.links[0] : '';

        return `
            <div class="sentinel-inc-card ${inc.is_scaled ? 'is-scaled' : ''} ${inc.resolved ? 'is-resolved' : ''}">
                <div class="sentinel-inc-head">
                    <div class="sentinel-inc-badges">
                        ${inc.is_scaled
                            ? `<span class="sentinel-scale-pill">🔥 ESCALADA $${Number(inc.daily_budget_usd || 0).toFixed(2)}/dia</span>`
                            : `<span class="studio-mini-badge muted">$${Number(inc.daily_budget_usd || 0).toFixed(2)}/dia</span>`}
                        <span class="studio-mini-badge ${inc.resolved ? 'ok' : (isDis ? 'err' : 'warn')}">
                            ${inc.resolved ? '✅ Resolvido' : (isDis ? '❌ DISAPPROVED' : '⚠️ WITH_ISSUES')}
                        </span>
                        ${recMax >= 2 ? `<span class="studio-mini-badge warn">🔁 Reincidente (${recMax}x)</span>` : ''}
                        ${polBadges}
                    </div>
                    <div class="sentinel-inc-actions">
                        <button type="button" class="btn btn-primary btn-sm" ${isAnalyzing ? 'disabled' : ''} onclick="analyzeSentinelIncident('${_sentEsc(inc.ad_id)}')">
                            ${isAnalyzing ? '⏳ Analisando...' : (ai ? '🔄 Reanalisar IA' : '🤖 Analisar com IA')}
                        </button>
                        <button type="button" class="btn btn-outline btn-sm" onclick="openSentinelIncidentInDuplicator('${_sentEsc(inc.account_id)}', '${_sentEsc(inc.post_id || '')}')">
                            🔎 Abrir no Duplicador
                        </button>
                    </div>
                </div>

                <div class="sentinel-inc-meta">
                    <div><strong>Conta:</strong> ${_sentEsc(inc.account_name)} • <strong>Campanha:</strong> ${_sentEsc(inc.campaign_name)}</div>
                    <div>
                        <strong>Conjunto:</strong> ${_sentEsc(inc.adset_name)} •
                        <strong>Anúncio:</strong> <code>${_sentEsc(inc.ad_name)}</code> •
                        <strong>Ativos no conjunto:</strong> ${Number(inc.adset_active_ads || 0)} •
                        <strong>Página:</strong> ${_sentEsc(inc.page_name || inc.page_id || '-')}
                    </div>
                    <div class="text-muted" style="font-size:11.5px;">
                        ${inc.spend_3d_usd > 0 ? `Gasto 3d: $${Number(inc.spend_3d_usd).toFixed(2)} • ` : ''}
                        ${inc.spend_today_usd > 0 ? `Hoje: $${Number(inc.spend_today_usd).toFixed(2)} • ` : ''}
                        ${inc.cpm > 0 ? `CPM: $${Number(inc.cpm).toFixed(2)} • ` : ''}
                        ${inc.ctr > 0 ? `CTR: ${Number(inc.ctr).toFixed(2)}% • ` : ''}
                        Atualizado Meta: ${_sentEsc(inc.updated_time || inc.last_seen_iso || '-')}
                    </div>
                </div>

                ${fbTxt ? `<div class="sentinel-inc-feedback">${fbTxt}</div>` : ''}
                ${(titlePreview || bodyPreview || linkPreview) ? `
                    <div class="sentinel-inc-copy">
                        ${titlePreview ? `<div><strong>Título:</strong> ${_sentEsc(titlePreview)}</div>` : ''}
                        ${bodyPreview ? `<div><strong>Texto:</strong> ${_sentEsc(bodyPreview.slice(0, 220))}${bodyPreview.length > 220 ? '...' : ''}</div>` : ''}
                        ${linkPreview ? `<div><strong>Link:</strong> <span class="text-muted">${_sentEsc(linkPreview)}</span></div>` : ''}
                    </div>
                ` : ''}
                ${aiHtml}
            </div>
        `;
    }).join('');
}

function onSentinelTabOpened() {
    loadSentinelState(false);
    if (!sentinelUiState.pollTimerId) {
        sentinelUiState.pollTimerId = setInterval(() => {
            const tab = document.getElementById('tab-sentinel');
            if (tab && tab.classList.contains('active') && document.visibilityState === 'visible') {
                loadSentinelState(true);
            }
        }, 60000);
    }
}

window.onSentinelTabOpened = onSentinelTabOpened;
window.runSentinelScanFromUI = runSentinelScanFromUI;
window.analyzeSentinelIncident = analyzeSentinelIncident;
window.analyzeSentinelGlobal = analyzeSentinelGlobal;
window.saveSentinelConfigFromUI = saveSentinelConfigFromUI;
window.testSentinelAlertFromUI = testSentinelAlertFromUI;
window.clearSentinelHistory = clearSentinelHistory;
window.toggleSentinelConfigPanel = toggleSentinelConfigPanel;
window.generateSentinelCronKey = generateSentinelCronKey;
window.updateSentinelCronUrlPreview = updateSentinelCronUrlPreview;
window.copySentinelCronUrl = copySentinelCronUrl;
window.onSentinelFilterChanged = onSentinelFilterChanged;
window.openSentinelIncidentInDuplicator = openSentinelIncidentInDuplicator;
