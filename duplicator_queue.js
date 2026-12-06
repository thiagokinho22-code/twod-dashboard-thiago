// ========================================================
// FILA DE TAREFAS INTELIGENTE (.DOCX / GOOGLE DOCS) - DUPLICADOR
// ========================================================

const DUP_QUEUE_STORAGE_KEY = 'twod_dup_queue_v1';

const dupQueueState = {
    tasks: [],
    sites: [],
    activeTaskId: '',
    hideDone: true,
    siteFilter: 'all',
    statusFilter: 'all',
    searchQuery: '',
    sourceLabel: '',
    collapsed: false,
    preparing: false
};

const _queueMetaCache = {
    campaignsByAcc: {},
    adsetsByCamp: {},
    packsByNiche: {},
    adsetPreviews: {}
};

const _queueWizardState = {
    open: false,
    loading: false,
    taskId: '',
    accountId: '',
    campaigns: [],
    campaignId: '',
    adsets: [],
    adsetId: '',
    promotePages: [],
    selectedPageOverride: 'auto',
    packObj: null,
    candidatePacks: [],
    allFolders: [],
    taskKind: 'duplicate', // 'duplicate' | 'reactivate'
    reactivateCount: 10,
    pausedAdSetsCount: 0,
    selectedBlockId: 'ranked', // 'ranked' | 'BLOCO-01' ...
    selectedCountries: [],
    scheduleMode: 'instant', // 'instant' | 'paused' | 'scheduled'
    scheduleDt: '',
    nameFormat: 'country_only',
    showFolderPicker: false,
    searchQueryInput: '',
    fbPreviewLoading: false,
    fbPreviewItems: [],
    fbPreviewError: '',
    fbPreviewSeq: 0,
    previewPackLang: '',
    loadError: ''
};

const _queueWorkerConfig = {
    tickMs: 1000,
    interTaskRestSecs: 4,
    preventiveRestSecs: 20,
    highQuotaRestSecs: 90,
    rateLimitMinRestSecs: 120
};

const _queueWorker = {
    running: false,
    paused: false,
    resting: false,
    restEndsAtMs: 0,
    restRemainingMs: 0,
    restReason: '',
    restBypassAllowed: true,
    restTimerId: null,
    skipRestRequested: false,
    currentTaskId: '',
    loopActive: false,
    completedInRun: 0
};

function _dqEsc(str) {
    if (typeof window.escHtml === 'function') return window.escHtml(str);
    return String(str || '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

function _dqNorm(str) {
    if (typeof normalizeText === 'function') return normalizeText(str || '');
    return String(str || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().trim();
}

function parseRgbFromCssColor(colorStr) {
    const raw = String(colorStr || '').trim().toLowerCase();
    if (!raw) return null;
    const hexM = raw.match(/^#([0-9a-f]{6})$/);
    if (hexM) {
        const h = hexM[1];
        return { r: parseInt(h.slice(0, 2), 16), g: parseInt(h.slice(2, 4), 16), b: parseInt(h.slice(4, 6), 16) };
    }
    const shortM = raw.match(/^#([0-9a-f]{3})$/);
    if (shortM) {
        const h = shortM[1];
        return { r: parseInt(h[0] + h[0], 16), g: parseInt(h[1] + h[1], 16), b: parseInt(h[2] + h[2], 16) };
    }
    const rgbM = raw.match(/rgba?\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)/);
    if (rgbM) {
        return { r: parseInt(rgbM[1], 10), g: parseInt(rgbM[2], 10), b: parseInt(rgbM[3], 10) };
    }
    return null;
}

function isCssColorGreen(colorStr) {
    const rgb = parseRgbFromCssColor(colorStr);
    if (!rgb) return false;
    return rgb.g >= 65 && rgb.g >= rgb.r + 18 && rgb.g >= rgb.b + 12;
}

function isCssColorOrange(colorStr) {
    const rgb = parseRgbFromCssColor(colorStr);
    if (!rgb) return false;
    return rgb.r >= 180 && rgb.g >= 65 && rgb.g <= 200 && rgb.b <= 90 && rgb.r > rgb.g + 30;
}

function extractParagraphsFromGoogleDocsHtml(htmlStr) {
    if (!htmlStr || typeof DOMParser === 'undefined') return [];
    const doc = new DOMParser().parseFromString(htmlStr, 'text/html');
    doc.querySelectorAll('br').forEach(br => br.replaceWith(doc.createTextNode('\n')));
    const blocks = doc.querySelectorAll('p, li, h1, h2, h3, h4, div, pre');
    const seen = new Set();
    const out = [];

    const checkNodeColors = (rootEl) => {
        let isGreen = false;
        let isOrange = false;
        const nodes = [rootEl, ...rootEl.querySelectorAll('span, font, b, strong, em, a, u, s, strike')];
        nodes.forEach(n => {
            const c = n.style?.color || n.getAttribute?.('color') || '';
            const bg = n.style?.backgroundColor || '';
            const txtDec = n.style?.textDecoration || n.style?.textDecorationLine || '';
            const tag = (n.tagName || '').toUpperCase();
            if (isCssColorGreen(c) || isCssColorGreen(bg) || tag === 'S' || tag === 'STRIKE' || txtDec.includes('line-through')) {
                isGreen = true;
            }
            if (isCssColorOrange(c)) {
                isOrange = true;
            }
        });
        return { isGreen, isOrange };
    };

    if (blocks.length > 0) {
        blocks.forEach(el => {
            // Ignora containers que encapsulam outros <p>/<li>
            if (el.querySelector('p, li, div, pre')) return;
            const rawLines = (el.textContent || '').replace(/\u00a0/g, ' ').split(/\r?\n/);
            const { isGreen, isOrange } = checkNodeColors(el);
            rawLines.forEach(rawLn => {
                const txt = rawLn.trim();
                if (!txt) return;
                const key = `${out.length}:${txt}`;
                if (seen.has(key)) return;
                seen.add(key);
                out.push({ text: txt, is_green: isGreen, is_orange: isOrange });
            });
        });
    }

    if (out.length === 0) {
        const plain = (doc.body?.textContent || '').split(/\r?\n/).map(s => s.trim()).filter(Boolean);
        return plain.map(text => ({ text, is_green: false, is_orange: false }));
    }
    return out;
}

const KNOWN_QUEUE_COUNTRY_REFS = [
    { key: 'eua_ing', patterns: ['eua ing', 'eua ingles', 'estados unidos ing', 'estados unidos ingles', 'us ing', 'us ingles'], label: 'EUA (Inglês)', searchAccountSet: 'estados unidos', blockId: null, countryName: 'EUA' },
    { key: 'eua_esp', patterns: ['eua esp', 'eua espanhol', 'eua ing/esp', 'estados unidos esp', 'estados unidos espanhol', 'us esp', 'us espanhol'], label: 'EUA (Espanhol)', searchAccountSet: 'estados unidos', blockId: null, countryName: 'EUA' },
    { key: 'eua', patterns: ['eua', 'estados unidos', 'usa', 'us'], label: 'EUA', searchAccountSet: 'estados unidos', blockId: null, countryName: 'EUA' },
    { key: 'brasil', patterns: ['brasil', 'brazil', 'br'], label: 'Brasil', searchAccountSet: 'brasil', blockId: null, countryName: 'Brasil' },
    { key: 'mexico', patterns: ['mexico', 'mx'], label: 'México', blockId: null, countryName: 'México' },

    // BLOCO-01 (Espanhol)
    { key: 'espanha', patterns: ['espanha', 'spain'], label: 'Espanha', blockId: 'BLOCO-01', countryName: 'Espanha' },
    { key: 'chile', patterns: ['chile'], label: 'Chile', blockId: 'BLOCO-01', countryName: 'Chile' },
    { key: 'argentina', patterns: ['argentina'], label: 'Argentina', blockId: 'BLOCO-01', countryName: 'Argentina' },
    { key: 'colombia', patterns: ['colombia'], label: 'Colômbia', blockId: 'BLOCO-01', countryName: 'Colômbia' },
    { key: 'venezuela', patterns: ['venezuela'], label: 'Venezuela', blockId: 'BLOCO-01', countryName: 'Venezuela' },
    { key: 'peru', patterns: ['peru'], label: 'Peru', blockId: 'BLOCO-01', countryName: 'Peru' },
    { key: 'porto_rico', patterns: ['porto rico', 'puerto rico'], label: 'Porto Rico', blockId: 'BLOCO-01', countryName: 'Porto Rico' },
    { key: 'costa_rica', patterns: ['costa rica'], label: 'Costa Rica', blockId: 'BLOCO-01', countryName: 'Costa Rica' },
    { key: 'equador', patterns: ['equador', 'ecuador'], label: 'Equador', blockId: 'BLOCO-01', countryName: 'Equador' },
    { key: 'honduras', patterns: ['honduras'], label: 'Honduras', blockId: 'BLOCO-01', countryName: 'Honduras' },
    { key: 'panama', patterns: ['panama'], label: 'Panamá', blockId: 'BLOCO-01', countryName: 'Panamá' },
    { key: 'nicaragua', patterns: ['nicaragua'], label: 'Nicarágua', blockId: 'BLOCO-01', countryName: 'Nicarágua' },
    { key: 'el_salvador', patterns: ['el salvador'], label: 'El Salvador', blockId: 'BLOCO-01', countryName: 'El Salvador' },
    { key: 'guatemala', patterns: ['guatemala'], label: 'Guatemala', blockId: 'BLOCO-01', countryName: 'Guatemala' },
    { key: 'rep_dominicana', patterns: ['republica dominicana', 'rep dominicana', 'dominican republic'], label: 'República Dominicana', blockId: 'BLOCO-01', countryName: 'República Dominicana' },

    // BLOCO-02 (Multi-idiomas)
    { key: 'servia', patterns: ['servia', 'serbia'], label: 'Sérvia', blockId: 'BLOCO-02', countryName: 'Sérvia' },
    { key: 'italia', patterns: ['italia', 'italy'], label: 'Itália', blockId: 'BLOCO-02', countryName: 'Itália' },
    { key: 'alemanha', patterns: ['alemanha', 'germany'], label: 'Alemanha', blockId: 'BLOCO-02', countryName: 'Alemanha' },
    { key: 'suica', patterns: ['suica', 'switzerland'], label: 'Suíça', blockId: 'BLOCO-02', countryName: 'Suíça' },
    { key: 'luxemburgo', patterns: ['luxemburgo', 'luxembourg'], label: 'Luxemburgo', blockId: 'BLOCO-02', countryName: 'Luxemburgo' },
    { key: 'holanda', patterns: ['holanda', 'netherlands', 'paises baixos'], label: 'Holanda', blockId: 'BLOCO-02', countryName: 'Holanda' },
    { key: 'belgica', patterns: ['belgica', 'belgium'], label: 'Bélgica', blockId: 'BLOCO-02', countryName: 'Bélgica' },
    { key: 'romenia', patterns: ['romenia', 'romania'], label: 'Romênia', blockId: 'BLOCO-02', countryName: 'Romênia' },
    { key: 'hungria', patterns: ['hungria', 'hungary'], label: 'Hungria', blockId: 'BLOCO-02', countryName: 'Hungria' },
    { key: 'rep_tcheca', patterns: ['republica tcheca', 'tchequia', 'czech republic', 'czechia'], label: 'República Tcheca', blockId: 'BLOCO-02', countryName: 'República Tcheca' },
    { key: 'eslovaquia', patterns: ['eslovaquia', 'slovakia'], label: 'Eslováquia', blockId: 'BLOCO-02', countryName: 'Eslováquia' },
    { key: 'india', patterns: ['india'], label: 'Índia', blockId: 'BLOCO-02', countryName: 'Índia' },
    { key: 'indonesia', patterns: ['indonesia'], label: 'Indonésia', blockId: 'BLOCO-02', countryName: 'Indonésia' },
    { key: 'paquistao', patterns: ['paquistao', 'pakistan'], label: 'Paquistão', blockId: 'BLOCO-02', countryName: 'Paquistão' },
    { key: 'polonia', patterns: ['polonia', 'poland'], label: 'Polônia', blockId: 'BLOCO-02', countryName: 'Polônia' },
    { key: 'ucrania', patterns: ['ucrania', 'ukraine'], label: 'Ucrânia', blockId: 'BLOCO-02', countryName: 'Ucrânia' },
    { key: 'filipinas', patterns: ['filipinas', 'philippines'], label: 'Filipinas', blockId: 'BLOCO-02', countryName: 'Filipinas' },

    // BLOCO-03 (Francês)
    { key: 'franca', patterns: ['franca', 'france'], label: 'França', blockId: 'BLOCO-03', countryName: 'França' },
    { key: 'benin', patterns: ['benin'], label: 'Benin', blockId: 'BLOCO-03', countryName: 'Benin' },
    { key: 'burkina_faso', patterns: ['burkina faso'], label: 'Burkina Faso', blockId: 'BLOCO-03', countryName: 'Burkina Faso' },
    { key: 'rep_dem_congo', patterns: ['republica democratica do congo', 'rd congo'], label: 'República Democrática do Congo', blockId: 'BLOCO-03', countryName: 'República Democrática do Congo' },
    { key: 'rep_congo', patterns: ['republica do congo', 'congo'], label: 'República do Congo', blockId: 'BLOCO-03', countryName: 'República do Congo' },
    { key: 'costa_marfim', patterns: ['costa do marfim', 'ivory coast'], label: 'Costa do Marfim', blockId: 'BLOCO-03', countryName: 'Costa do Marfim' },
    { key: 'gabao', patterns: ['gabao', 'gabon'], label: 'Gabão', blockId: 'BLOCO-03', countryName: 'Gabão' },
    { key: 'guine', patterns: ['guine', 'guinea'], label: 'Guiné', blockId: 'BLOCO-03', countryName: 'Guiné' },
    { key: 'mali', patterns: ['mali'], label: 'Mali', blockId: 'BLOCO-03', countryName: 'Mali' },
    { key: 'senegal', patterns: ['senegal'], label: 'Senegal', blockId: 'BLOCO-03', countryName: 'Senegal' },
    { key: 'togo', patterns: ['togo'], label: 'Togo', blockId: 'BLOCO-03', countryName: 'Togo' },
    { key: 'burundi', patterns: ['burundi'], label: 'Burundi', blockId: 'BLOCO-03', countryName: 'Burundi' },
    { key: 'camaroes', patterns: ['camaroes', 'cameroon'], label: 'Camarões', blockId: 'BLOCO-03', countryName: 'Camarões' },
    { key: 'canada', patterns: ['canada'], label: 'Canadá', blockId: 'BLOCO-03', countryName: 'Canadá' },
    { key: 'haiti', patterns: ['haiti'], label: 'Haiti', blockId: 'BLOCO-03', countryName: 'Haiti' },
    { key: 'madagascar', patterns: ['madagascar'], label: 'Madagascar', blockId: 'BLOCO-03', countryName: 'Madagascar' },
    { key: 'argelia', patterns: ['argelia', 'algeria'], label: 'Argélia', blockId: 'BLOCO-03', countryName: 'Argélia' },
    { key: 'mauritania', patterns: ['mauritania'], label: 'Mauritânia', blockId: 'BLOCO-03', countryName: 'Mauritânia' },

    // BLOCO-04 (Russo)
    { key: 'cazaquistao', patterns: ['cazaquistao', 'kazakhstan'], label: 'Cazaquistão', blockId: 'BLOCO-04', countryName: 'Cazaquistão' },
    { key: 'uzbequistao', patterns: ['uzbequistao', 'uzbekistan'], label: 'Uzbequistão', blockId: 'BLOCO-04', countryName: 'Uzbequistão' },
    { key: 'belarus', patterns: ['belarus', 'bielorrussia'], label: 'Belarus', blockId: 'BLOCO-04', countryName: 'Belarus' },
    { key: 'azerbaijao', patterns: ['azerbaijao', 'azerbaijan'], label: 'Azerbaijão', blockId: 'BLOCO-04', countryName: 'Azerbaijão' },
    { key: 'tadjiquistao', patterns: ['tadjiquistao', 'tajikistan'], label: 'Tadjiquistão', blockId: 'BLOCO-04', countryName: 'Tadjiquistão' },
    { key: 'quirguistao', patterns: ['quirguistao', 'kyrgyzstan'], label: 'Quirguistão', blockId: 'BLOCO-04', countryName: 'Quirguistão' },
    { key: 'armenia', patterns: ['armenia'], label: 'Armênia', blockId: 'BLOCO-04', countryName: 'Armênia' },
    { key: 'georgia', patterns: ['georgia'], label: 'Geórgia', blockId: 'BLOCO-04', countryName: 'Geórgia' },
    { key: 'lituania', patterns: ['lituania', 'lithuania'], label: 'Lituânia', blockId: 'BLOCO-04', countryName: 'Lituânia' },

    // BLOCO-05 (Árabe)
    { key: 'egito', patterns: ['egito', 'egypt'], label: 'Egito', blockId: 'BLOCO-05', countryName: 'Egito' },
    { key: 'marrocos', patterns: ['marrocos', 'morocco'], label: 'Marrocos', blockId: 'BLOCO-05', countryName: 'Marrocos' },
    { key: 'libia', patterns: ['libia', 'libya'], label: 'Líbia', blockId: 'BLOCO-05', countryName: 'Líbia' },
    { key: 'iraque', patterns: ['iraque', 'iraq'], label: 'Iraque', blockId: 'BLOCO-05', countryName: 'Iraque' },
    { key: 'tunisia', patterns: ['tunisia'], label: 'Tunísia', blockId: 'BLOCO-05', countryName: 'Tunísia' },
    { key: 'palestina', patterns: ['palestina', 'palestine'], label: 'Palestina', blockId: 'BLOCO-05', countryName: 'Palestina' },
    { key: 'iemen', patterns: ['iemen', 'yemen'], label: 'Iêmen', blockId: 'BLOCO-05', countryName: 'Iêmen' },
    { key: 'jordania', patterns: ['jordania', 'jordan'], label: 'Jordânia', blockId: 'BLOCO-05', countryName: 'Jordânia' },

    // BLOCO-06 (Inglês)
    { key: 'irlanda', patterns: ['irlanda', 'ireland'], label: 'Irlanda', blockId: 'BLOCO-06', countryName: 'Irlanda' },
    { key: 'africa_do_sul', patterns: ['africa do sul', 'south africa'], label: 'África do Sul', blockId: 'BLOCO-06', countryName: 'África do Sul' },
    { key: 'reino_unido', patterns: ['reino unido', 'uk', 'united kingdom'], label: 'Reino Unido', blockId: 'BLOCO-06', countryName: 'Reino Unido' },
    { key: 'emirados_arabes', patterns: ['emirados arabes unidos', 'emirados arabes', 'uae', 'united arab emirates'], label: 'Emirados Árabes Unidos', blockId: 'BLOCO-06', countryName: 'Emirados Árabes Unidos' },
    { key: 'nova_zelandia', patterns: ['nova zelandia', 'new zealand'], label: 'Nova Zelândia', blockId: 'BLOCO-06', countryName: 'Nova Zelândia' },
    { key: 'australia', patterns: ['australia'], label: 'Austrália', blockId: 'BLOCO-06', countryName: 'Austrália' },
    { key: 'nigeria', patterns: ['nigeria'], label: 'Nigéria', blockId: 'BLOCO-06', countryName: 'Nigéria' },
    { key: 'jamaica', patterns: ['jamaica'], label: 'Jamaica', blockId: 'BLOCO-06', countryName: 'Jamaica' },
    { key: 'singapura', patterns: ['singapura', 'singapore'], label: 'Singapura', blockId: 'BLOCO-06', countryName: 'Singapura' }
];

function parseDupTaskActionSpec(rawAction) {
    const raw = String(rawAction || '').trim();
    const norm = _dqNorm(raw);

    const hasBloco = /\bbloco\b/.test(norm);

    let countriesCount = 0;
    const countMatch = norm.match(/(?:^|[\s,;|+])\+?(\d+)\s*paises\b|(?:^|[\s,;|+])\+?(\d+)\s*pais\b/);
    if (countMatch) {
        countriesCount = parseInt(countMatch[1] || countMatch[2], 10) || 0;
    } else if (/^\s*paises\s*$/i.test(norm) || /(?:^|[,;\-\s|])paises(?=$|[,;|])/.test(norm)) {
        countriesCount = 5;
    }

    let reactivate = null;
    const reactMatch = norm.match(/\breativar\s+(\d+|todos)\b/);
    if (reactMatch) {
        reactivate = {
            count: reactMatch[1] === 'todos' ? 'all' : (parseInt(reactMatch[1], 10) || 10),
            label: reactMatch[1] === 'todos' ? 'Todos pausados' : `${reactMatch[1]} conjuntos`
        };
    }

    const extraCopies = [];
    const segments = raw.split(/[,;]+|\s+\+\s+|\be\b(?=\s*\d+\s*(?:c[oó]pias?|x)\b)/i).map(s => s.trim()).filter(Boolean);
    segments.forEach(seg => {
        const sNorm = _dqNorm(seg);
        const cpM = sNorm.match(/(\d+)\s*(?:copias?\b|x\b)\s*(.*)/);
        if (!cpM) return;
        const copyCount = parseInt(cpM[1], 10) || 1;
        const restNorm = (cpM[2] || sNorm).replace(/[()]/g, ' ').replace(/\s+/g, ' ').trim();
        const matchedCountries = [];
        KNOWN_QUEUE_COUNTRY_REFS.forEach(ref => {
            if (ref.key === 'eua' && matchedCountries.some(c => c.key === 'eua_ing' || c.key === 'eua_esp')) return;
            if (ref.key === 'rep_congo' && matchedCountries.some(c => c.key === 'rep_dem_congo')) return;
            if (ref.patterns.some(pat => new RegExp(`(?:^|[^a-z0-9])${pat}(?:$|[^a-z0-9])`, 'i').test(restNorm))) {
                matchedCountries.push(ref);
            }
        });
        const utmMatches = seg.match(/utm[\s\-_]*\d+(?:\s*(?:e|,)\s*\d+)?/gi) || [];
        const activeCountriesFlag = /cada pais ativo|paises ativos|paises na utm|dos paises/.test(restNorm);
        extraCopies.push({
            raw: seg,
            count: copyCount,
            countries: matchedCountries,
            utms: utmMatches.map(u => u.toUpperCase()),
            activeCountriesFlag
        });
    });

    const badges = [];
    if (hasBloco) badges.push({ kind: 'bloco', text: '📦 Bloco' });
    if (countriesCount > 0) badges.push({ kind: 'countries', text: `🌍 ${countriesCount} países` });
    extraCopies.forEach(ec => {
        const cTxt = ec.countries.length ? ec.countries.map(c => c.label).join(' + ') : (ec.activeCountriesFlag ? 'Países ativos/UTM' : 'Cópia');
        const uTxt = ec.utms.length ? ` (${ec.utms.join(', ')})` : '';
        badges.push({ kind: 'copies', text: `📑 ${ec.count}x ${cTxt}${uTxt}` });
    });
    if (reactivate) badges.push({ kind: 'reactivate', text: `▶️ Reativar ${reactivate.label}` });

    return { hasBloco, countriesCount, extraCopies, reactivate, badges };
}

function normalizeSiteKey(siteName) {
    const n = _dqNorm(siteName).replace(/\s+/g, '').replace(/^\[|\]$/g, '');
    if (!n) return 'geral';
    if (n.includes('twodcompany')) return n.includes('blog') ? 'blog.twodcompany' : 'twodcompany';
    if (n.includes('app.simplificando')) return 'app.simplificando';
    if (n.includes('hub.simplificando')) return 'hub.simplificando';
    if (n.includes('ai.simplificando')) return 'ai.simplificando';
    if (n.includes('kiuvix')) return 'kiuvix';
    if (n.includes('blingalax')) return 'blog.blingalax';
    if (n.includes('f4rol')) return 'f4rol';
    if (n.includes('kiocom')) return 'kiocom';
    if (n.includes('thehatsune')) return 'thehatsune';
    return n;
}

function extractCleanSiteHeaderLabel(rawText) {
    let clean = String(rawText || '').trim();
    if (/^\[.+\]$/.test(clean)) clean = clean.slice(1, -1).trim();
    clean = clean.replace(/^#{1,4}\s+/, '').replace(/^@site\s+/i, '').trim();
    return clean;
}

function isLikelySiteHeaderLine(txt, pObj) {
    const raw = String(txt || '').trim();
    if (!raw) return false;
    if (raw.includes('|')) return false;
    if (/^\d{2,7}\s+\d{1,3}\s*[-–—:]/.test(raw)) return false;
    if (/^\[.+\]$/.test(raw) || /^@site\s+/i.test(raw) || /^#{1,4}\s+[a-z]/i.test(raw)) return true;
    if (pObj?.is_orange) return true;
    const norm = _dqNorm(raw);
    if (/^(ai|app|hub|blog)\.[a-z0-9.-]+$/i.test(raw)) return true;
    if (/^(twodcompany|kiuvix|blingalax|simplificando|f4rol|kiocom|thehatsune)(?:\.[a-z.]+)?(\s|$)/i.test(norm) && !/\d{2,}/.test(norm)) return true;
    return false;
}

function normalizeCampaignTargetLabel(rawTarget) {
    const t = String(rawTarget || '').trim();
    if (!t) return '';
    const utmM = t.match(/^utm[\s\-_]*(\d+)?$/i);
    if (utmM) return utmM[1] !== undefined ? `UTM-${utmM[1]}` : 'UTM';
    const postM = t.match(/^post\s*id(?:\s*[-_]\s*(\d+))?$/i);
    if (postM) return postM[1] !== undefined ? `PostID-${postM[1]}` : 'PostID';
    return '';
}

function parseCleanPipeTaskLine(text) {
    if (!text || !text.includes('|')) return null;
    let clean = String(text).trim();
    let markedDone = false;
    const donePrefix = clean.match(/^(?:\[x\]|✅|✔)\s*(.+)$/i);
    if (donePrefix) {
        markedDone = true;
        clean = donePrefix[1].trim();
    }

    const parts = clean.split('|').map(p => p.trim()).filter(Boolean);
    if (parts.length < 3) return null;

    const postM = parts[0].match(/^#?(\d{2,7})$/);
    if (!postM) return null;
    const postId = postM[1];

    const accPart = parts[1];
    const accNumM = accPart.match(/(?:conta\s*)?#?0?(\d{1,3})\b/i);
    const hintM = accPart.match(/\(([^)]+)\)/);
    let accountHint = hintM ? hintM[1].trim() : '';
    if (!accountHint && /^[A-Z]{2,5}-[A-Za-z0-9._-]+-\d{1,3}$/i.test(accPart)) {
        accountHint = accPart;
    }
    const accountNum = accNumM ? parseInt(accNumM[1], 10) : (accountHint.match(/-0?(\d{1,3})$/) ? parseInt(accountHint.match(/-0?(\d{1,3})$/)[1], 10) : 0);
    if (!accountNum) return null;

    let idx = 2;
    let campaignTarget = '';
    const targetCandidate = normalizeCampaignTargetLabel(parts[idx]);
    if (targetCandidate) {
        campaignTarget = targetCandidate;
        idx++;
    }

    let niche = '';
    const actionParts = [];
    for (let i = idx; i < parts.length; i++) {
        const seg = parts[i];
        const nicheM = seg.match(/^nicho\s*:\s*(.+)$/i);
        if (nicheM) {
            niche = nicheM[1].trim();
        } else if (seg) {
            actionParts.push(seg);
        }
    }

    const rawAction = actionParts.join('; ').trim();
    if (!rawAction) return null;

    return {
        postId,
        accountNum,
        accountHint,
        campaignTarget,
        niche,
        rawAction,
        markedDone
    };
}

function parseDupQueueParagraphs(paragraphs, sourceLabel = '') {
    let currentSite = 'Geral';
    let currentSiteKey = 'geral';
    const sitesSet = new Set();
    const tasks = [];

    (paragraphs || []).forEach((pObj, idx) => {
        const text = String(pObj?.text || '').trim();
        if (!text) return;

        if (isLikelySiteHeaderLine(text, pObj)) {
            currentSite = extractCleanSiteHeaderLabel(text);
            currentSiteKey = normalizeSiteKey(currentSite);
            sitesSet.add(currentSite);
            return;
        }

        const pipeParsed = parseCleanPipeTaskLine(text);
        if (pipeParsed) {
            const actionSpec = parseDupTaskActionSpec(pipeParsed.rawAction);
            const done = Boolean(pObj?.is_green || pipeParsed.markedDone);
            sitesSet.add(currentSite);
            tasks.push({
                id: `dq_${idx}_${pipeParsed.postId}_${pipeParsed.accountNum}_${pipeParsed.campaignTarget || 'any'}`,
                site: currentSite,
                siteKey: currentSiteKey,
                postId: pipeParsed.postId,
                accountNum: pipeParsed.accountNum,
                accountNumPad: String(pipeParsed.accountNum).padStart(2, '0'),
                accountHint: pipeParsed.accountHint || '',
                campaignTarget: pipeParsed.campaignTarget || '',
                niche: pipeParsed.niche || '',
                rawText: text,
                rawAction: pipeParsed.rawAction,
                actionSpec,
                done,
                autoGreen: Boolean(pObj?.is_green),
                orderIdx: tasks.length
            });
            return;
        }

        const taskM = text.match(/^\s*(?:(?:\[x\]|✅|✔)\s*)?(\d{2,7})\s+(\d{1,3})\s*[-–—:]\s*(.+)$/);
        if (!taskM) return;

        const markedDone = /^(?:\[x\]|✅|✔)/.test(text.trim());
        const postId = taskM[1];
        const accountNum = parseInt(taskM[2], 10);
        const rawAction = taskM[3].trim();
        const actionSpec = parseDupTaskActionSpec(rawAction);
        const done = Boolean(pObj?.is_green || markedDone);

        sitesSet.add(currentSite);
        tasks.push({
            id: `dq_${idx}_${postId}_${accountNum}`,
            site: currentSite,
            siteKey: currentSiteKey,
            postId,
            accountNum,
            accountNumPad: String(accountNum).padStart(2, '0'),
            accountHint: '',
            campaignTarget: '',
            niche: '',
            rawText: text,
            rawAction,
            actionSpec,
            done,
            autoGreen: Boolean(pObj?.is_green),
            orderIdx: tasks.length
        });
    });

    return {
        tasks,
        sites: Array.from(sitesSet),
        sourceLabel: sourceLabel || 'Lista importada'
    };
}

function getTaskQueueStatus(t) {
    if (!t) return 'pending_review';
    if (t.done) return 'done';
    if (t.queueStatus) return t.queueStatus;
    return 'pending_review';
}

function normalizeQueueTaskDefaults(t) {
    if (!t || typeof t !== 'object') return t;
    const status = t.done ? 'done' : (t.queueStatus || 'pending_review');
    // Se a aba foi fechada no meio de execução/descanso, volta automaticamente para 'queued'
    const normalizedStatus = (status === 'running' || status === 'waiting_quota')
        ? (t.approvedConfig ? 'queued' : 'pending_review')
        : status;
    return {
        ...t,
        done: Boolean(t.done || normalizedStatus === 'done'),
        queueStatus: normalizedStatus,
        approvedConfig: t.approvedConfig || null,
        errorInfo: t.errorInfo || null,
        waitingNote: t.waitingNote || '',
        completedNote: t.completedNote || ''
    };
}

function saveDupQueueState() {
    try {
        localStorage.setItem(DUP_QUEUE_STORAGE_KEY, JSON.stringify({
            tasks: dupQueueState.tasks,
            sites: dupQueueState.sites,
            activeTaskId: dupQueueState.activeTaskId,
            hideDone: dupQueueState.hideDone,
            siteFilter: dupQueueState.siteFilter,
            statusFilter: dupQueueState.statusFilter,
            sourceLabel: dupQueueState.sourceLabel
        }));
    } catch (_) { }
}

function loadDupQueueState() {
    try {
        const raw = localStorage.getItem(DUP_QUEUE_STORAGE_KEY);
        if (!raw) return;
        const parsed = JSON.parse(raw);
        if (Array.isArray(parsed?.tasks)) {
            dupQueueState.tasks = parsed.tasks.map(normalizeQueueTaskDefaults);
            dupQueueState.sites = Array.isArray(parsed.sites) ? parsed.sites : [];
            dupQueueState.activeTaskId = parsed.activeTaskId || '';
            dupQueueState.hideDone = parsed.hideDone !== false;
            dupQueueState.siteFilter = parsed.siteFilter || 'all';
            dupQueueState.statusFilter = parsed.statusFilter || 'all';
            dupQueueState.sourceLabel = parsed.sourceLabel || '';
        }
    } catch (_) { }
}

function getSiteSearchTokens(siteKey) {
    const k = normalizeSiteKey(siteKey);
    if (k === 'blog.twodcompany') return { required: ['blog', 'twod'], fallback: ['twodcompany', 'twod'], exclude: [] };
    if (k === 'twodcompany') return { required: ['twodcompany'], fallback: ['twod'], exclude: ['blog'] };
    if (k === 'app.simplificando') return { required: ['app', 'simplificando'], fallback: ['app'], exclude: [] };
    if (k === 'hub.simplificando') return { required: ['hub', 'simplificando'], fallback: ['hub'], exclude: [] };
    if (k === 'ai.simplificando') return { required: ['ai', 'simplificando'], fallback: ['simplificando'], exclude: [] };
    if (k === 'kiuvix') return { required: ['kiuvix'], fallback: [], exclude: [] };
    if (k === 'blog.blingalax') return { required: ['blingalax'], fallback: ['bling'], exclude: [] };
    if (k === 'f4rol') return { required: ['f4rol'], fallback: ['farol'], exclude: [] };
    if (k === 'kiocom') return { required: ['kiocom'], fallback: [], exclude: [] };
    if (k === 'thehatsune') return { required: ['thehatsune'], fallback: ['hatsune'], exclude: [] };
    return { required: [_dqNorm(k).split('.')[0]], fallback: [], exclude: [] };
}

function findMetaAccountForQueueTask(task, accountsList = null) {
    const accounts = Array.isArray(accountsList) ? accountsList : (metaState?.accounts || []);
    if (!task || accounts.length === 0) return null;

    const numInt = String(task.accountNum);
    const numPad = task.accountNumPad || String(task.accountNum).padStart(2, '0');
    const tokens = getSiteSearchTokens(task.siteKey || task.site);
    const numRe = new RegExp(`(?:^|[-_\\s#])0?${numInt}(?:$|[-_\\s\\]])`);
    const hintNorm = _dqNorm(task.accountHint || '');
    const hintBmM = hintNorm.match(/^([a-z]{2,5})[-_\s]/);
    const hintBm = hintBmM ? hintBmM[1] : '';

    let best = null;
    let bestScore = -1;

    accounts.forEach(acc => {
        const normName = _dqNorm(acc?.name || '');
        if (!normName) return;
        const hasNum = numRe.test(normName) || normName.includes(`-${numPad}`) || normName.endsWith(numPad);
        if (!hasNum) return;

        let score = 0;
        if (hintNorm && normName === hintNorm) {
            score += 300;
        } else if (tokens.required.every(t => normName.includes(t))) {
            score += 100;
        } else if (tokens.fallback.length > 0 && tokens.fallback.some(t => normName.includes(t))) {
            score += 45;
        } else {
            return;
        }

        if (hintBm && (normName.startsWith(`${hintBm}-`) || normName.includes(` ${hintBm}-`))) {
            score += 80;
        }
        if (tokens.exclude.some(ex => normName.includes(ex))) {
            score -= 60;
        }
        if (acc.account_status === 1) score += 20;
        if (normName.includes(`-${numPad}`) || normName.includes(` ${numPad}`)) score += 10;

        if (score > bestScore) {
            bestScore = score;
            best = acc;
        }
    });

    return bestScore >= 40 ? best : null;
}

function setDupQueueStatusMsg(msg, tone = 'info') {
    const el = document.getElementById('dup-queue-status');
    if (!el) return;
    if (!msg) {
        el.classList.add('twod-hidden');
        el.innerHTML = '';
        return;
    }
    el.classList.remove('twod-hidden');
    const palette = {
        info: { bg: 'rgba(59,130,246,0.12)', bd: 'rgba(59,130,246,0.35)', fg: '#93c5fd' },
        success: { bg: 'rgba(16,185,129,0.12)', bd: 'rgba(16,185,129,0.35)', fg: '#34d399' },
        warn: { bg: 'rgba(245,158,11,0.12)', bd: 'rgba(245,158,11,0.35)', fg: '#fbbf24' },
        error: { bg: 'rgba(239,68,68,0.12)', bd: 'rgba(239,68,68,0.4)', fg: '#fca5a5' }
    }[tone] || { bg: 'rgba(59,130,246,0.12)', bd: 'rgba(59,130,246,0.35)', fg: '#93c5fd' };
    el.style.cssText = `background:${palette.bg}; border:1px solid ${palette.bd}; color:${palette.fg}; padding:9px 12px; border-radius:8px; font-size:12px; margin-top:10px;`;
    el.innerHTML = msg;
}

function applyParsedQueueResult(parsed, resetFilters = true) {
    dupQueueState.tasks = (parsed.tasks || []).map(t => ({
        ...normalizeQueueTaskDefaults(t),
        queueStatus: t.done ? 'done' : (t.queueStatus || 'pending_review')
    }));
    dupQueueState.sites = parsed.sites || [];
    dupQueueState.sourceLabel = parsed.sourceLabel || '';
    dupQueueState.activeTaskId = '';
    if (resetFilters) {
        dupQueueState.siteFilter = 'all';
        dupQueueState.statusFilter = 'all';
    }
    saveDupQueueState();
    populateDupQueueSiteFilter();
    renderDupQueueList();

    const total = dupQueueState.tasks.length;
    const doneN = dupQueueState.tasks.filter(t => getTaskQueueStatus(t) === 'done').length;
    const pendingN = dupQueueState.tasks.filter(t => getTaskQueueStatus(t) === 'pending_review').length;
    const queuedN = dupQueueState.tasks.filter(t => ['queued', 'running', 'waiting_quota'].includes(getTaskQueueStatus(t))).length;
    if (total === 0) {
        setDupQueueStatusMsg('⚠️ Nenhuma linha válida encontrada. Formatos aceitos: <code>2494 | Conta 01 | UTM-1 | bloco</code> ou legado <code>24572 1 - 5 países</code>.', 'warn');
    } else {
        setDupQueueStatusMsg(`✅ Fila carregada (${_dqEsc(dupQueueState.sourceLabel)}): <strong>${pendingN} aguardando seu OK</strong>${queuedN ? ` • <strong>${queuedN} na fila</strong>` : ''} • <strong>${doneN} já feito(s)</strong>.`, 'success');
    }
}

function mergeParsedTasksIntoQueue(parsed, sourceLabel = 'Adicionado à fila') {
    const incoming = parsed?.tasks || [];
    if (incoming.length === 0) {
        setDupQueueStatusMsg('⚠️ Nenhuma linha nova válida encontrada para adicionar à fila.', 'warn');
        return 0;
    }
    const existing = (dupQueueState.tasks || []).map(t => normalizeQueueTaskDefaults({ ...t }));
    const existingKeys = new Set(existing.map(t => `${t.siteKey || normalizeSiteKey(t.site)}|${t.postId}|${t.accountNum}|${(t.campaignTarget || '').toUpperCase()}|${_dqNorm(t.rawAction)}`));
    let added = 0;
    incoming.forEach(nt => {
        const k = `${nt.siteKey || normalizeSiteKey(nt.site)}|${nt.postId}|${nt.accountNum}|${(nt.campaignTarget || '').toUpperCase()}|${_dqNorm(nt.rawAction)}`;
        if (existingKeys.has(k)) return;
        existingKeys.add(k);
        const normTask = normalizeQueueTaskDefaults({
            ...nt,
            id: `qt_${existing.length}_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`,
            orderIdx: existing.length
        });
        existing.push(normTask);
        added++;
    });
    const sites = Array.from(new Set(existing.map(t => t.site).filter(Boolean)));
    dupQueueState.tasks = existing;
    dupQueueState.sites = sites;
    dupQueueState.sourceLabel = sourceLabel;
    saveDupQueueState();
    populateDupQueueSiteFilter();
    renderDupQueueList();
    setDupQueueStatusMsg(`➕ <strong>${added} nova(s) tarefa(s)</strong> adicionada(s) à fila! Clique em <strong>🧭 Revisar &amp; Enfileirar</strong> para aprovar.`, added > 0 ? 'success' : 'info');
    return added;
}

function populateDupQueueSiteFilter() {
    const sel = document.getElementById('dup-queue-site-filter');
    if (!sel) return;
    const prev = dupQueueState.siteFilter || 'all';
    const uniqSites = Array.from(new Set((dupQueueState.tasks || []).map(t => t.site).filter(Boolean)));
    sel.innerHTML = '<option value="all">Todos os Sites (' + uniqSites.length + ')</option>';
    uniqSites.forEach(s => {
        const count = dupQueueState.tasks.filter(t => t.site === s && !t.done).length;
        const opt = document.createElement('option');
        opt.value = s;
        opt.textContent = `${s} (${count} pend.)`;
        sel.appendChild(opt);
    });
    if (prev !== 'all' && uniqSites.includes(prev)) {
        sel.value = prev;
    } else {
        dupQueueState.siteFilter = 'all';
        sel.value = 'all';
    }
}

function getQueueStatusBadgeHtml(status, task) {
    if (status === 'done') return '<span class="studio-mini-badge ok">✅ Concluído</span>';
    if (status === 'running') return '<span class="studio-mini-badge info">⚙️ Executando...</span>';
    if (status === 'waiting_quota') return '<span class="studio-mini-badge warn">😴 Descansando Cota</span>';
    if (status === 'queued') {
        const remCount = task?.approvedConfig?.countriesToDuplicate?.length;
        const suffix = task?.approvedConfig?.taskKind === 'reactivate'
            ? ' (Reativar)'
            : (remCount ? ` (${remCount} países)` : '');
        return `<span class="studio-mini-badge info">🚀 Na Fila${suffix}</span>`;
    }
    if (status === 'error') return '<span class="studio-mini-badge err" style="background:rgba(239,68,68,0.18); color:#fca5a5; border-color:rgba(239,68,68,0.45);">⚠️ Erro</span>';
    if (status === 'ignored') return '<span class="studio-mini-badge muted">🚫 Ignorado</span>';
    return '<span class="studio-mini-badge warn">⏳ Aguarda OK</span>';
}

function renderDupQueueList() {
    const listEl = document.getElementById('dup-queue-list');
    const summaryEl = document.getElementById('dup-queue-summary-pills');
    const bodyWrap = document.getElementById('dup-queue-loaded-wrap');
    if (!listEl) return;

    const allTasks = dupQueueState.tasks || [];
    if (allTasks.length === 0) {
        if (bodyWrap) bodyWrap.classList.add('twod-hidden');
        listEl.innerHTML = '';
        if (summaryEl) summaryEl.innerHTML = '<span class="studio-mini-badge muted">Nenhuma lista carregada</span>';
        renderDupQueueWorkerBar();
        renderDupQueueErrorsSection();
        return;
    }

    if (bodyWrap) bodyWrap.classList.remove('twod-hidden');

    const hideDoneChk = document.getElementById('dup-queue-hide-done');
    if (hideDoneChk) hideDoneChk.checked = dupQueueState.hideDone;
    const statusSel = document.getElementById('dup-queue-status-filter');
    if (statusSel) statusSel.value = dupQueueState.statusFilter || 'all';

    const doneCount = allTasks.filter(t => getTaskQueueStatus(t) === 'done').length;
    const errorCount = allTasks.filter(t => getTaskQueueStatus(t) === 'error').length;
    const queuedCount = allTasks.filter(t => ['queued', 'running', 'waiting_quota'].includes(getTaskQueueStatus(t))).length;
    const reviewCount = allTasks.filter(t => getTaskQueueStatus(t) === 'pending_review').length;

    if (summaryEl) {
        summaryEl.innerHTML = `
            <span class="studio-mini-badge warn">⏳ ${reviewCount} aguarda OK</span>
            ${queuedCount > 0 ? `<span class="studio-mini-badge info">🚀 ${queuedCount} na fila</span>` : ''}
            <span class="studio-mini-badge ok">✅ ${doneCount} concluído(s)</span>
            ${errorCount > 0 ? `<span class="studio-mini-badge err" style="background:rgba(239,68,68,0.18); color:#fca5a5; border-color:rgba(239,68,68,0.45);">⚠️ ${errorCount} erro(s)</span>` : ''}
        `;
    }

    const qNorm = _dqNorm(dupQueueState.searchQuery || '');
    const stFilter = dupQueueState.statusFilter || 'all';
    const filtered = allTasks.filter(t => {
        const st = getTaskQueueStatus(t);
        if (stFilter !== 'all') {
            if (stFilter === 'queued') {
                if (!['queued', 'running', 'waiting_quota'].includes(st)) return false;
            } else if (st !== stFilter) {
                return false;
            }
        } else if (dupQueueState.hideDone && (st === 'done' || st === 'ignored')) {
            return false;
        }
        if (dupQueueState.siteFilter !== 'all' && t.site !== dupQueueState.siteFilter) return false;
        if (qNorm) {
            const hay = _dqNorm(`${t.site} ${t.postId} ${t.accountNumPad} ${t.accountHint || ''} ${t.campaignTarget || ''} ${t.niche || ''} ${t.rawAction}`);
            if (!hay.includes(qNorm)) return false;
        }
        return true;
    });

    renderDupQueueWorkerBar();
    renderDupQueueErrorsSection();

    if (filtered.length === 0) {
        listEl.innerHTML = '<div class="text-muted" style="font-size:12px; padding:12px;">Nenhum item visível com os filtros atuais (desmarque "Ocultar concluídos" ou troque o filtro de status).</div>';
        return;
    }

    listEl.innerHTML = filtered.map(task => {
        const st = getTaskQueueStatus(task);
        const matchedAcc = findMetaAccountForQueueTask(task);
        const isActive = dupQueueState.activeTaskId === task.id;
        const targetBadge = task.campaignTarget
            ? `<span class="dup-queue-target-pill ${/^utm/i.test(task.campaignTarget) ? 'is-utm' : 'is-postid'}">${/^utm/i.test(task.campaignTarget) ? '🏷️' : '🎯'} ${_dqEsc(task.campaignTarget)}</span>`
            : '';
        const nicheBadge = task.niche
            ? `<span class="dup-queue-niche-pill">${_dqEsc(task.niche)}</span>`
            : '';
        const accLabel = task.accountHint
            ? `Conta ${_dqEsc(task.accountNumPad)} (${_dqEsc(task.accountHint)})`
            : `Conta ${_dqEsc(task.accountNumPad)}`;
        const accBadge = matchedAcc
            ? `<span class="studio-mini-badge ok" title="${_dqEsc(matchedAcc.name)} (${_dqEsc(matchedAcc.id)})">🟢 ${_dqEsc(matchedAcc.name)}</span>`
            : `<span class="studio-mini-badge muted" title="Esta conta/BM não apareceu no token atual da Meta API">⚠️ BM/Conta #${_dqEsc(task.accountNumPad)} não conectada</span>`;
        const badgesHtml = (task.actionSpec?.badges || []).map(b =>
            `<span class="dup-queue-chip is-${_dqEsc(b.kind)}">${_dqEsc(b.text)}</span>`
        ).join('');
        const statusBadgeHtml = getQueueStatusBadgeHtml(st, task);

        const rowActionBtns = st === 'running'
            ? `<span class="studio-mini-badge info">⚙️ Rodando</span>`
            : (st === 'queued' || st === 'waiting_quota'
                ? `<button type="button" class="btn btn-outline btn-sm" onclick="removeTaskFromExecutionQueue('${_dqEsc(task.id)}')" title="Tirar da fila e voltar para revisão">↩️ Tirar da Fila</button>`
                : (st === 'error'
                    ? `<button type="button" class="btn btn-primary btn-sm" onclick="recheckQueueErrorTask('${_dqEsc(task.id)}')">🔄 Verificar</button>`
                    : `<button type="button" class="btn btn-primary btn-sm" onclick="openQueueReviewWizard('${_dqEsc(task.id)}')">🧭 Revisar</button>
                       <button type="button" class="btn btn-outline btn-sm" ${dupQueueState.preparing ? 'disabled' : ''} onclick="prepareDupQueueTask('${_dqEsc(task.id)}')" title="Carregar no formulário manual da tela">⚡ Tela</button>`
                )
            );

        return `
            <div class="dup-queue-row is-${_dqEsc(st)} ${isActive ? 'is-active' : ''}" id="dup-queue-row-${_dqEsc(task.id)}">
                <label class="dup-queue-done-chk" title="${task.done ? 'Marcado como concluído (verde)' : 'Marcar como feito'}">
                    <input type="checkbox" ${task.done ? 'checked' : ''} onchange="toggleDupQueueTaskDone('${_dqEsc(task.id)}', this.checked)">
                </label>
                <div class="dup-queue-main">
                    <div class="dup-queue-top">
                        ${statusBadgeHtml}
                        <span class="dup-queue-site-pill">${_dqEsc(task.site)}</span>
                        <strong class="dup-queue-postid">Post ${_dqEsc(task.postId)}</strong>
                        ${targetBadge}
                        <span class="dup-queue-acc-num">${accLabel}</span>
                        ${nicheBadge}
                        ${accBadge}
                    </div>
                    <div class="dup-queue-action-txt">${_dqEsc(task.rawAction)}</div>
                    <div class="dup-queue-chips">${badgesHtml}</div>
                </div>
                <div class="dup-queue-actions" style="display:flex; gap:6px; flex-wrap:wrap;">
                    ${rowActionBtns}
                </div>
            </div>
        `;
    }).join('');
}

function toggleDupQueueCard() {
    const body = document.getElementById('dup-queue-body');
    const btn = document.getElementById('btn-dup-queue-toggle');
    if (!body) return;
    dupQueueState.collapsed = !dupQueueState.collapsed;
    body.classList.toggle('twod-hidden', dupQueueState.collapsed);
    if (btn) btn.textContent = dupQueueState.collapsed ? 'Expandir' : 'Recolher';
}

function toggleDupQueueHideDone(val) {
    dupQueueState.hideDone = Boolean(val);
    saveDupQueueState();
    renderDupQueueList();
}

function onDupQueueSiteFilterChanged(val) {
    dupQueueState.siteFilter = val || 'all';
    renderDupQueueList();
}

function onDupQueueStatusFilterChanged(val) {
    dupQueueState.statusFilter = val || 'all';
    saveDupQueueState();
    renderDupQueueList();
}

function onDupQueueSearchInput(val) {
    dupQueueState.searchQuery = val || '';
    renderDupQueueList();
}

function toggleDupQueueTaskDone(taskId, isDone) {
    const t = (dupQueueState.tasks || []).find(x => x.id === taskId);
    if (!t) return;
    t.done = Boolean(isDone);
    t.queueStatus = t.done ? 'done' : 'pending_review';
    saveDupQueueState();
    populateDupQueueSiteFilter();
    renderDupQueueList();
    if (dupQueueState.activeTaskId === taskId) {
        renderActiveQueueBanner(t, null);
    }
}

function clearDupQueue() {
    if ((dupQueueState.tasks || []).length > 0 && !confirm('Limpar a fila de campanhas carregada?')) return;
    pauseQueueWorker();
    _queueWizardState.open = false;
    const wizBox = document.getElementById('dup-queue-wizard-box');
    if (wizBox) wizBox.classList.add('twod-hidden');
    dupQueueState.tasks = [];
    dupQueueState.sites = [];
    dupQueueState.activeTaskId = '';
    dupQueueState.sourceLabel = '';
    dupQueueState.statusFilter = 'all';
    try { localStorage.removeItem(DUP_QUEUE_STORAGE_KEY); } catch (_) { }
    const pasteEl = document.getElementById('dup-queue-paste-box');
    if (pasteEl) pasteEl.value = '';
    const banner = document.getElementById('dup-queue-active-banner');
    if (banner) banner.classList.add('twod-hidden');
    setDupQueueStatusMsg('');
    populateDupQueueSiteFilter();
    renderDupQueueList();
}

async function handleDupQueueDocxUpload(fileList) {
    const file = Array.from(fileList || []).find(f => /\.docx$/i.test(f.name));
    if (!file) {
        alert('Selecione um arquivo .docx exportado do Google Docs ou Word.');
        return;
    }
    setDupQueueStatusMsg(`⏳ Lendo <strong>${_dqEsc(file.name)}</strong> e detectando linhas verdes (já feitas)...`, 'info');
    try {
        const resp = await apiFetch('/api/duplicator/parse-docx', {
            method: 'POST',
            headers: { 'Content-Type': 'application/octet-stream' },
            body: file
        });
        const data = await resp.json();
        if (!resp.ok || !data.success) {
            throw new Error(data.error || `Erro HTTP ${resp.status}`);
        }
        const parsed = parseDupQueueParagraphs(data.paragraphs || [], file.name);
        applyParsedQueueResult(parsed, true);
    } catch (e) {
        setDupQueueStatusMsg(`❌ Erro ao ler .docx: ${_dqEsc(e.message)}`, 'error');
    }
}

function handleDupQueuePasteFromClipboard(e) {
    const html = e?.clipboardData?.getData ? e.clipboardData.getData('text/html') : '';
    const plain = e?.clipboardData?.getData ? e.clipboardData.getData('text/plain') : '';
    if (!html && !plain) return;

    if (html) {
        e.preventDefault();
        const pasteEl = document.getElementById('dup-queue-paste-box');
        if (pasteEl) pasteEl.value = plain || '';
        const paragraphs = extractParagraphsFromGoogleDocsHtml(html);
        let parsed = parseDupQueueParagraphs(paragraphs, 'Colado do Google Docs');
        if (plain) {
            const plainParagraphs = plain.split(/\r?\n/).map(line => ({ text: line.trim(), is_green: false, is_orange: false })).filter(p => p.text);
            const plainParsed = parseDupQueueParagraphs(plainParagraphs, 'Texto colado');
            if (plainParsed.tasks.length > parsed.tasks.length) {
                parsed = plainParsed;
            }
        }
        if (parsed.tasks.length > 0) {
            applyParsedQueueResult(parsed, true);
            return;
        }
    }
}

function loadDupQueueFromPasteBox(mode = 'replace') {
    const pasteEl = document.getElementById('dup-queue-paste-box');
    const txt = (pasteEl?.value || '').trim();
    if (!txt) {
        alert('Cole o texto do Google Docs ou suba um arquivo .docx primeiro.');
        return;
    }
    const paragraphs = txt.split(/\r?\n/).map(line => ({ text: line.trim(), is_green: false, is_orange: false })).filter(p => p.text);
    const parsed = parseDupQueueParagraphs(paragraphs, 'Texto colado');
    if (mode === 'merge' && (dupQueueState.tasks || []).length > 0) {
        mergeParsedTasksIntoQueue(parsed, 'Adicionado na fila');
    } else {
        applyParsedQueueResult(parsed, true);
    }
}

// ========================================================
// PREPARAÇÃO INTELIGENTE NA CAMPANHA ("PRÉ-PRONTO")
// ========================================================

function selectBestBlockForTask(campaignId, adsetObj) {
    const blockIds = Object.keys(META_COUNTRY_BLOCKS).filter(id => id !== 'BLOCO-OBS');
    let bestReadyIncomplete = null;
    let firstIncomplete = null;
    const summaryRows = [];

    blockIds.forEach(bId => {
        const stats = getBlockStats(bId);
        const crStats = getBlockCreativeSummary(bId);
        const hasCreative = crStats.status === 'ok' || crStats.status === 'partial';
        summaryRows.push({
            blockId: bId,
            title: META_COUNTRY_BLOCKS[bId].title,
            existing: stats.existing,
            total: stats.total,
            missing: stats.missing,
            isComplete: stats.isComplete,
            hasCreative,
            creativeStatus: crStats.status
        });
        if (!stats.isComplete) {
            if (!firstIncomplete) firstIncomplete = bId;
            if (!bestReadyIncomplete && hasCreative) bestReadyIncomplete = bId;
        }
    });

    const chosenBlock = bestReadyIncomplete || firstIncomplete || 'BLOCO-01';
    metaState.checkedCountries = {};
    metaState.expandedBlocks = {};
    selectCountryBlock(chosenBlock);
    if (typeof selectMissingCountriesOnly === 'function') {
        selectMissingCountriesOnly(chosenBlock);
    }
    return { chosenBlock, summaryRows };
}

function rankAndSelectNCountries(targetCount, campaignId, adsetObj) {
    const candidates = [];
    const blockIds = Object.keys(META_COUNTRY_BLOCKS).filter(id => id !== 'BLOCO-OBS');

    blockIds.forEach((bId, bIdx) => {
        const blk = META_COUNTRY_BLOCKS[bId];
        (blk.countries || []).forEach((country, cIdx) => {
            if (findExistingAdSetForCountry(country)) return;
            const cLang = (country.langCode || (blk.langCode && blk.langCode !== 'multi' ? blk.langCode : 'es')).toLowerCase();
            const crReady = Boolean(isCreativeReadyForLang(campaignId, adsetObj, cLang)?.ready);
            const isPriority = Boolean(country.priority);
            const score = (crReady ? 1000 : 0) + (isPriority ? 200 : 0) - bIdx * 10 - cIdx;
            candidates.push({
                blockId: bId,
                blockTitle: blk.title,
                country,
                lang: cLang,
                crReady,
                isPriority,
                score
            });
        });
    });

    candidates.sort((a, b) => b.score - a.score);
    const picked = candidates.slice(0, Math.max(1, targetCount));

    if (picked.length === 0) {
        return { chosenBlock: 'BLOCO-01', picked: [], inBlockNames: [], reason: 'Todos os países dos blocos já estão criados nesta campanha!' };
    }

    const chosenBlock = picked[0].blockId;
    metaState.checkedCountries = {};
    metaState.expandedBlocks = {};

    picked.forEach(p => {
        if (!metaState.checkedCountries[p.blockId]) metaState.checkedCountries[p.blockId] = {};
        metaState.checkedCountries[p.blockId][p.country.adSetName] = true;
        metaState.expandedBlocks[p.blockId] = true;
    });

    metaState.activeBlockId = chosenBlock;
    if (typeof renderBlockNav === 'function') renderBlockNav();
    if (typeof updateBlockCounter === 'function') updateBlockCounter();
    else if (typeof updateDuplicatorLanguageNotice === 'function') updateDuplicatorLanguageNotice();

    const touchedBlocks = [...new Set(picked.map(p => p.blockId))];
    const readyCount = picked.filter(p => p.crReady).length;
    const prioCount = picked.filter(p => p.isPriority).length;
    const blockSummary = touchedBlocks.length === 1
        ? (META_COUNTRY_BLOCKS[chosenBlock]?.title || chosenBlock)
        : `${touchedBlocks.length} blocos (${touchedBlocks.map(b => b.replace('BLOCO-', 'B')).join(' + ')})`;
    const reason = `${picked.length} país(es) marcado(s) em ${blockSummary}` +
        (readyCount > 0 ? ` • ${readyCount} com idioma/criativo pronto` : '') +
        (prioCount > 0 ? ` • ${prioCount} prioritário(s) ⭐` : '');

    return {
        chosenBlock,
        picked,
        inBlockNames: picked.map(p => p.country.adSetName),
        reason
    };
}

function jumpQueueCountryReference(blockId, countryName) {
    if (blockId && META_COUNTRY_BLOCKS[blockId]) {
        metaState.checkedCountries = {};
        if (!metaState.expandedBlocks) metaState.expandedBlocks = {};
        metaState.expandedBlocks[blockId] = true;
        metaState.activeBlockId = blockId;
        const blk = META_COUNTRY_BLOCKS[blockId];
        metaState.checkedCountries[blockId] = {};
        (blk.countries || []).forEach(c => {
            metaState.checkedCountries[blockId][c.adSetName] = _dqNorm(c.adSetName) === _dqNorm(countryName);
        });
        if (typeof renderBlockNav === 'function') renderBlockNav();
        if (typeof updateBlockCounter === 'function') updateBlockCounter();
        document.querySelector(`.block-acc-item[data-block="${blockId}"]`)?.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
    } else {
        alert(`"${countryName}" é um conjunto mestre/especial (ex.: EUA ou Brasil) fora da grade de blocos — selecione o conjunto "${countryName}" no Conjunto Base ou duplique direto no Gerenciador com a UTM indicada.`);
    }
}

async function reactivatePausedAdSetsFromQueue(limitCount) {
    if (!hasActiveMetaAuth() || !metaState.selectedCampaignId) {
        alert('Selecione uma campanha primeiro.');
        return;
    }
    const paused = (metaState.adsets || []).filter(a => a.status === 'PAUSED');
    if (paused.length === 0) {
        alert('Nenhum conjunto PAUSED encontrado nesta campanha.');
        return;
    }
    const count = limitCount === 'all' ? paused.length : Math.min(paused.length, Number(limitCount) || 10);
    const targets = paused.slice(0, count);
    const previewNames = targets.map(a => `• ${a.name}`).join('\n');
    if (!confirm(`Reativar ${targets.length} conjunto(s) PAUSED para ACTIVE na campanha?\n\n${previewNames}`)) {
        return;
    }
    let ok = 0;
    let fail = 0;
    for (const adset of targets) {
        try {
            const res = await metaGraphPost(`/${META_GRAPH_VERSION}/${adset.id}`, { status: 'ACTIVE' });
            if (res && !res.error) {
                adset.status = 'ACTIVE';
                ok++;
            } else {
                fail++;
            }
        } catch (_) {
            fail++;
        }
    }
    renderBlockNav();
    renderCountriesGrid();
    const t = (dupQueueState.tasks || []).find(x => x.id === dupQueueState.activeTaskId);
    if (t) renderActiveQueueBanner(t, { reactivateResult: `▶️ Reativados: ${ok} OK${fail ? ` • ⚠️ ${fail} falha(s)` : ''}` });
    alert(`Reativação concluída: ${ok} conjunto(s) ligados em ACTIVE${fail ? `, ${fail} erro(s)` : ''}.`);
}

function renderActiveQueueBanner(task, prepMeta = null) {
    const banner = document.getElementById('dup-queue-active-banner');
    if (!banner || !task) return;
    banner.classList.remove('twod-hidden');

    const blockSummaryHtml = (prepMeta?.blockSummary || []).map(b => {
        const cls = b.isComplete ? 'ok' : (b.hasCreative ? 'ready' : 'muted');
        const icon = b.isComplete ? '✅' : (b.hasCreative ? '🎬' : '⏳');
        const active = b.blockId === metaState.activeBlockId ? 'is-current' : '';
        return `<button type="button" class="dup-queue-block-pill is-${cls} ${active}" onclick="selectCountryBlock('${_dqEsc(b.blockId)}')" title="Ir para ${_dqEsc(b.title)}">${icon} ${_dqEsc(b.blockId.replace('BLOCO-', 'B'))}: ${b.existing}/${b.total}</button>`;
    }).join('');

    const copiesBtns = (task.actionSpec?.extraCopies || []).flatMap(ec =>
        (ec.countries || []).map(c =>
            `<button type="button" class="btn-chip" onclick="jumpQueueCountryReference('${_dqEsc(c.blockId || '')}', '${_dqEsc(c.countryName)}')">📑 ${_dqEsc(ec.count)}x ${_dqEsc(c.label)}${ec.utms?.length ? ` (${_dqEsc(ec.utms.join(', '))})` : ''}</button>`
        )
    ).join('');

    const pausedCount = (metaState.adsets || []).filter(a => a.status === 'PAUSED').length;
    const reactivateBtn = task.actionSpec?.reactivate
        ? `<button type="button" class="btn-chip btn-chip-primary" onclick="reactivatePausedAdSetsFromQueue('${_dqEsc(String(task.actionSpec.reactivate.count))}')">▶️ Reativar ${task.actionSpec.reactivate.count === 'all' ? `Todos (${pausedCount})` : `${task.actionSpec.reactivate.count} de ${pausedCount}`} Pausado(s)</button>`
        : '';

    const reasonLine = prepMeta?.reasonText
        ? `<div style="margin-top:6px; font-size:12px; color:#bfdbfe;">${_dqEsc(prepMeta.reasonText)}</div>`
        : '';
    const reactResLine = prepMeta?.reactivateResult
        ? `<div style="margin-top:6px; font-size:12px; color:#34d399; font-weight:600;">${_dqEsc(prepMeta.reactivateResult)}</div>`
        : '';

    const bannerTarget = task.campaignTarget
        ? `<span class="dup-queue-target-pill ${/^utm/i.test(task.campaignTarget) ? 'is-utm' : 'is-postid'}">${/^utm/i.test(task.campaignTarget) ? '🏷️' : '🎯'} ${_dqEsc(task.campaignTarget)}</span>`
        : '';

    banner.innerHTML = `
        <div class="dup-queue-banner-head">
            <div>
                <span class="dup-queue-site-pill">${_dqEsc(task.site)}</span>
                <strong>Tarefa Ativa: Post ${_dqEsc(task.postId)} (Conta ${_dqEsc(task.accountNumPad)})</strong>
                ${bannerTarget}
                <span style="color:#cbd5e1;"> — ${_dqEsc(task.rawAction)}</span>
            </div>
            <div style="display:flex; gap:6px; flex-wrap:wrap; align-items:center;">
                <button type="button" class="btn btn-sm ${task.done ? 'btn-secondary' : 'btn-primary'}" onclick="toggleDupQueueTaskDone('${_dqEsc(task.id)}', ${!task.done})">
                    ${task.done ? '✅ Concluído (Desfazer)' : '✅ Marcar como Feito'}
                </button>
                <button type="button" class="btn-chip" onclick="document.getElementById('dup-queue-active-banner').classList.add('twod-hidden')">✕</button>
            </div>
        </div>
        ${reasonLine}
        ${reactResLine}
        ${blockSummaryHtml ? `<div class="dup-queue-block-pills">${blockSummaryHtml}</div>` : ''}
        ${(copiesBtns || reactivateBtn) ? `<div style="margin-top:8px; display:flex; gap:6px; flex-wrap:wrap; align-items:center;">${copiesBtns}${reactivateBtn}</div>` : ''}
    `;
}

function scoreCampaignForQueueTarget(camp, campaignTarget = '') {
    const name = String(camp?.name || '');
    const target = String(campaignTarget || '').trim();
    let score = camp?.status === 'ACTIVE' ? 50 : 0;
    if (!target) return score;

    const utmM = target.match(/^utm[\s\-_]*(\d+)?$/i);
    if (utmM) {
        const num = utmM[1];
        if (num !== undefined) {
            const numInt = String(parseInt(num, 10));
            const numPad = numInt.padStart(2, '0');
            const exactUtmRe = new RegExp(`(?:^|[^a-z0-9])utm[\\s\\-_]*0?(?:${numInt}|${numPad})(?:$|[^0-9])`, 'i');
            if (exactUtmRe.test(name)) score += 500;
            else if (/\butm\b/i.test(name)) score += 40;
            else score -= 120;
        } else if (/\butm\b/i.test(name)) {
            score += 200;
        }
        return score;
    }

    if (/^post\s*id/i.test(target)) {
        const postM = target.match(/(\d+)$/);
        if (postM) {
            const numInt = String(parseInt(postM[1], 10));
            const exactPostRe = new RegExp(`(?:^|[^a-z0-9])post\\s*id[\\s\\-_]*0?${numInt}(?:$|[^0-9])`, 'i');
            if (exactPostRe.test(name)) score += 500;
        }
        if (/\bpost\s*id(?:\s*[-_]\s*\d+)?\b/i.test(name)) score += 300;
        else if (!/\butm\b/i.test(name)) score += 100;
        else score -= 120;
    }
    return score;
}

async function findAndSelectCampaignByPostId(accountId, postId, accountNum, campaignTarget = '') {
    const campRegex = new RegExp(`(?:^|[^0-9])${postId}(?:$|[^0-9])`);
    const rankMatches = (list) => {
        const matches = (list || []).filter(c => campRegex.test(c?.name || ''));
        if (matches.length === 0) return [];
        return [...matches].sort((a, b) => scoreCampaignForQueueTarget(b, campaignTarget) - scoreCampaignForQueueTarget(a, campaignTarget));
    };

    let ranked = rankMatches(metaState.campaigns || []);
    const needsRemoteRefresh = ranked.length === 0 || (
        campaignTarget && scoreCampaignForQueueTarget(ranked[0], campaignTarget) < 250
    );

    if (needsRemoteRefresh && accountId) {
        const filtering = JSON.stringify([{ field: 'name', operator: 'CONTAIN', value: String(postId) }]);
        const data = await metaGraphGet(`/${META_GRAPH_VERSION}/${accountId}/campaigns?fields=id,name,status,objective&filtering=${encodeURIComponent(filtering)}&limit=50`);
        const remoteList = Array.isArray(data?.data) ? data.data : [];
        if (remoteList.length > 0) {
            const existingIds = new Set((metaState.campaigns || []).map(c => c.id));
            remoteList.forEach(rc => { if (!existingIds.has(rc.id)) metaState.campaigns.push(rc); });
            ranked = rankMatches(metaState.campaigns || []);
        }
    }

    const targetCamp = ranked[0] || null;
    if (!targetCamp) return null;

    const searchInput = document.getElementById('search-meta-campaign');
    const selectCamp = document.getElementById('select-meta-campaign');
    if (searchInput) searchInput.value = String(postId);
    renderMetaCampaignOptions(ranked, false);
    if (selectCamp) {
        selectCamp.value = targetCamp.id;
    }
    await onMetaCampaignSelected();
    return targetCamp;
}

async function prepareDupQueueTask(taskId) {
    if (dupQueueState.preparing) return;
    const task = (dupQueueState.tasks || []).find(t => t.id === taskId);
    if (!task) return;

    if (!hasActiveMetaAuth()) {
        alert('Conecte o token da Meta antes de preparar uma tarefa da fila.');
        return;
    }

    const matchedAcc = findMetaAccountForQueueTask(task);
    if (!matchedAcc) {
        setDupQueueStatusMsg(
            `⚠️ Conta <strong>#${_dqEsc(task.accountNumPad)} (${_dqEsc(task.site)})</strong> não encontrada nas contas conectadas ao token atual (${(metaState.accounts || []).length} contas carregadas). Conecte a BM correspondente ou atribua os ativos ao Usuário do Sistema.`,
            'warn'
        );
        return;
    }

    dupQueueState.preparing = true;
    dupQueueState.activeTaskId = taskId;
    saveDupQueueState();
    renderDupQueueList();
    setDupQueueStatusMsg(`⏳ Preparando <strong>${_dqEsc(task.site)} • Conta ${_dqEsc(task.accountNumPad)} • Post ${_dqEsc(task.postId)}${task.campaignTarget ? ` (${_dqEsc(task.campaignTarget)})` : ''}</strong>...`, 'info');

    try {
        const selectAcc = document.getElementById('select-meta-account');
        if (selectAcc && selectAcc.value !== matchedAcc.id) {
            selectAcc.value = matchedAcc.id;
            await onMetaAccountSelected();
        } else if (!metaState.campaigns || metaState.campaigns.length === 0) {
            await onMetaAccountSelected();
        }

        const camp = await findAndSelectCampaignByPostId(matchedAcc.id, task.postId, task.accountNum, task.campaignTarget || '');
        if (!camp) {
            setDupQueueStatusMsg(
                `❌ Campanha com Post ID <strong>${_dqEsc(task.postId)}</strong> não encontrada na conta <strong>${_dqEsc(matchedAcc.name)}</strong>.`,
                'error'
            );
            return;
        }

        try {
            if (typeof ensureLinkedPackHydrated === 'function') {
                await ensureLinkedPackHydrated(camp.id, false);
            }
        } catch (_) { }

        const spec = task.actionSpec || {};
        let reasonText = `Campanha "${camp.name}" carregada (${(metaState.adsets || []).length} conjunto(s)).`;
        let blockSummary = [];

        if (spec.hasBloco) {
            const bRes = selectBestBlockForTask(camp.id, metaState.selectedAdSet);
            blockSummary = bRes.summaryRows;
            const blkTitle = META_COUNTRY_BLOCKS[bRes.chosenBlock]?.title || bRes.chosenBlock;
            const bStats = getBlockStats(bRes.chosenBlock);
            reasonText = `Bloco pendente selecionado: ${blkTitle} (${bStats.missing} país(es) faltante(s) marcado(s)).`;
        } else if (spec.countriesCount > 0) {
            const pRes = rankAndSelectNCountries(spec.countriesCount, camp.id, metaState.selectedAdSet);
            reasonText = pRes.reason;
            blockSummary = Object.keys(META_COUNTRY_BLOCKS).filter(id => id !== 'BLOCO-OBS').map(bId => {
                const st = getBlockStats(bId);
                const cr = getBlockCreativeSummary(bId);
                return { blockId: bId, title: META_COUNTRY_BLOCKS[bId].title, existing: st.existing, total: st.total, missing: st.missing, isComplete: st.isComplete, hasCreative: cr.status !== 'pending' };
            });
        }

        renderActiveQueueBanner(task, { reasonText, blockSummary });
        setDupQueueStatusMsg(`✅ Pré-pronto: <strong>${_dqEsc(camp.name)}</strong> — ${_dqEsc(reasonText)}`, 'success');

        document.getElementById('dup-queue-active-banner')?.scrollIntoView({ behavior: 'smooth', block: 'center' });
    } catch (e) {
        setDupQueueStatusMsg(`❌ Erro ao preparar Post ${_dqEsc(task.postId)}: ${_dqEsc(e.message)}`, 'error');
    } finally {
        dupQueueState.preparing = false;
        renderDupQueueList();
    }
}

function serializeDupQueueTasksToCleanText(tasks) {
    const groups = new Map();
    (tasks || []).forEach(t => {
        const site = t.site || 'Geral';
        if (!groups.has(site)) groups.set(site, []);
        groups.get(site).push(t);
    });
    const blocks = [];
    groups.forEach((items, site) => {
        const lines = [`[${site}]`];
        items.forEach(t => {
            const prefix = t.done ? '✅ ' : '';
            const acc = t.accountHint ? `Conta ${t.accountNumPad} (${t.accountHint})` : `Conta ${t.accountNumPad}`;
            const target = t.campaignTarget || 'PostID';
            const nichePart = t.niche ? ` | Nicho: ${t.niche}` : '';
            lines.push(`${prefix}${t.postId} | ${acc} | ${target} | ${t.rawAction}${nichePart}`);
        });
        blocks.push(lines.join('\n'));
    });
    return blocks.join('\n\n');
}

function importDupQueueFromExternal(payload = {}) {
    const rawText = String(payload.text || '').trim();
    if (!rawText) return { success: false, count: 0 };

    const mode = payload.mode === 'merge' ? 'merge' : 'replace';
    const sourceLabel = payload.sourceLabel || 'Extensão FUN Digital';
    const paragraphs = rawText.split(/\r?\n/).map(line => ({ text: line.trim(), is_green: false, is_orange: false })).filter(p => p.text);
    const parsed = parseDupQueueParagraphs(paragraphs, sourceLabel);
    if (!parsed.tasks || parsed.tasks.length === 0) {
        return { success: false, count: 0 };
    }

    if (mode === 'merge' && Array.isArray(dupQueueState.tasks) && dupQueueState.tasks.length > 0) {
        const merged = dupQueueState.tasks.map(t => ({ ...t }));
        const keyOf = (t) => `${t.siteKey || normalizeSiteKey(t.site)}|${t.postId}|${t.accountNum}|${(t.campaignTarget || '').toUpperCase()}`;
        const indexByKey = new Map();
        merged.forEach((t, i) => indexByKey.set(keyOf(t), i));

        parsed.tasks.forEach(nt => {
            const k = keyOf(nt);
            if (indexByKey.has(k)) {
                const idx = indexByKey.get(k);
                const prev = merged[idx];
                const combinedParts = [prev.rawAction, nt.rawAction].join('; ').split(/\s*[;,]\s*/).filter(Boolean);
                const uniqueActions = Array.from(new Set(combinedParts));
                const nextRawAction = uniqueActions.join('; ');
                merged[idx] = normalizeQueueTaskDefaults({
                    ...prev,
                    accountHint: nt.accountHint || prev.accountHint,
                    niche: nt.niche || prev.niche,
                    rawAction: nextRawAction,
                    actionSpec: parseDupTaskActionSpec(nextRawAction),
                    done: false,
                    queueStatus: prev.queueStatus === 'done' || prev.queueStatus === 'ignored' ? 'pending_review' : (prev.queueStatus || 'pending_review')
                });
            } else {
                indexByKey.set(k, merged.length);
                merged.push(normalizeQueueTaskDefaults({ ...nt, orderIdx: merged.length }));
            }
        });

        const sites = Array.from(new Set(merged.map(t => t.site).filter(Boolean)));
        applyParsedQueueResult({ tasks: merged, sites, sourceLabel }, false);
    } else {
        applyParsedQueueResult(parsed, true);
    }

    const pasteEl = document.getElementById('dup-queue-paste-box');
    if (pasteEl) {
        pasteEl.value = serializeDupQueueTasksToCleanText(dupQueueState.tasks);
    }

    if (dupQueueState.collapsed) {
        dupQueueState.collapsed = false;
        document.getElementById('dup-queue-body')?.classList.remove('twod-hidden');
        const btn = document.getElementById('btn-dup-queue-toggle');
        if (btn) btn.textContent = 'Recolher';
    }

    if (payload.autoSwitchTab !== false) {
        const appContainer = document.getElementById('app-container');
        if (appContainer && !appContainer.classList.contains('twod-hidden') && typeof window.switchTab === 'function') {
            window.switchTab('duplicador');
            document.getElementById('dup-queue-card')?.scrollIntoView({ behavior: 'smooth', block: 'start' });
        } else {
            try { localStorage.setItem('twod_active_tab', 'duplicador'); } catch (_) { }
        }
    }

    return { success: true, count: dupQueueState.tasks.length };
}

function handleExternalDupQueueMessage(event) {
    if (event.source !== window || !event.data || typeof event.data !== 'object') return;
    if (event.data.source === 'twod-fun-ext' && event.data.type === 'TWOD_DUP_QUEUE_IMPORT') {
        const res = importDupQueueFromExternal(event.data.payload || {});
        window.postMessage({
            source: 'twod-hub-page',
            type: 'TWOD_DUP_QUEUE_ACK',
            requestId: event.data.requestId || '',
            result: res
        }, window.location.origin);
    }
}

// ========================================================
// MODO FILA AUTÔNOMA: REVISÃO GUIADA, WORKER & ERROS
// ========================================================

async function fetchAccountCampaignsIsolated(accountId, postIdHint = '') {
    if (!accountId) return [];
    const now = Date.now();
    const cached = _queueMetaCache.campaignsByAcc[accountId];
    let list = (cached && (now - cached.at) < 90000) ? [...cached.list] : null;

    if (!list) {
        let allCamps = [];
        let nextUrl = `/${META_GRAPH_VERSION}/${accountId}/campaigns?fields=id,name,status,objective&limit=250`;
        for (let page = 0; page < 2 && nextUrl; page++) {
            const data = await metaGraphGet(nextUrl);
            if (Array.isArray(data?.data) && data.data.length > 0) {
                allCamps = allCamps.concat(data.data);
            }
            nextUrl = data?.paging?.next || null;
        }
        list = allCamps;
        _queueMetaCache.campaignsByAcc[accountId] = { at: now, list: [...allCamps] };
    }

    if (postIdHint) {
        const postRe = new RegExp(`(?:^|[^0-9])${postIdHint}(?:$|[^0-9])`);
        if (!list.some(c => postRe.test(c?.name || ''))) {
            try {
                const filtering = JSON.stringify([{ field: 'name', operator: 'CONTAIN', value: String(postIdHint) }]);
                const rem = await metaGraphGet(`/${META_GRAPH_VERSION}/${accountId}/campaigns?fields=id,name,status,objective&filtering=${encodeURIComponent(filtering)}&limit=50`);
                const remoteList = Array.isArray(rem?.data) ? rem.data : [];
                const seenIds = new Set(list.map(c => c.id));
                remoteList.forEach(rc => {
                    if (!seenIds.has(rc.id)) {
                        list.push(rc);
                        seenIds.add(rc.id);
                    }
                });
                _queueMetaCache.campaignsByAcc[accountId] = { at: now, list: [...list] };
            } catch (_) { }
        }
    }
    return list;
}

async function fetchCampaignAdSetsIsolated(campaignId, forceRefresh = false) {
    if (!campaignId) return [];
    const now = Date.now();
    const cached = _queueMetaCache.adsetsByCamp[campaignId];
    if (!forceRefresh && cached && (now - cached.at) < 45000) {
        return [...cached.list];
    }
    const data = await metaGraphGet(`/${META_GRAPH_VERSION}/${campaignId}/adsets?fields=id,name,daily_budget,start_time,end_time,targeting,status,dsa_beneficiary,dsa_payor,regional_regulated_categories,regional_regulation_identities&limit=100`);
    const list = Array.isArray(data?.data) ? data.data : [];
    _queueMetaCache.adsetsByCamp[campaignId] = { at: now, list: [...list] };
    return list;
}

function pickBestBaseAdSetForQueue(adsetsList) {
    if (!Array.isArray(adsetsList) || adsetsList.length === 0) return null;
    const scoreOf = (a) => {
        let s = a.status === 'ACTIVE' ? 200 : 0;
        const n = _dqNorm(a.name || '');
        if (/brasil|brazil|\bpt\b|portugues/.test(n)) s += 90;
        else if (/estados unidos|eua|united states|\ben\b|ingles/.test(n)) s += 70;
        const codes = (a.targeting?.geo_locations?.countries || []).map(c => String(c).toUpperCase());
        if (codes.length === 1 && (codes[0] === 'BR' || codes[0] === 'US')) s += 40;
        return s;
    };
    return [...adsetsList].sort((a, b) => scoreOf(b) - scoreOf(a))[0];
}

async function searchOneDriveCandidatePacksIsolated(query, forceRefresh = false) {
    const cleanQ = String(query || '').trim();
    if (!cleanQ) return [];
    const normQ = _dqNorm(cleanQ);
    if (!forceRefresh && Array.isArray(loadedPacksByNicheSlug?.[normQ]) && loadedPacksByNicheSlug[normQ].length > 0) {
        return loadedPacksByNicheSlug[normQ];
    }
    try {
        const q = `niche=${encodeURIComponent(cleanQ)}${forceRefresh ? '&refresh=true' : ''}`;
        const resp = await apiFetch(`/api/onedrive/niche-packs?${q}`);
        const data = await resp.json();
        if (data?.success && Array.isArray(data.packs)) {
            if (typeof loadedPacksByNicheSlug === 'object') loadedPacksByNicheSlug[normQ] = data.packs;
            if (typeof loadedNichePacksMap === 'object') {
                data.packs.forEach(p => {
                    loadedNichePacksMap[p.pack_id || p.name] = p;
                    loadedNichePacksMap[p.name] = p;
                });
            }
            return data.packs;
        }
    } catch (_) { }
    return [];
}

async function listOneDriveFoldersForWizard(forceRefresh = false) {
    if (!forceRefresh && Array.isArray(_queueWizardState.allFolders) && _queueWizardState.allFolders.length > 0) {
        return _queueWizardState.allFolders;
    }
    try {
        const resp = await apiFetch(`/api/onedrive/folders${forceRefresh ? '?refresh=true' : ''}`);
        const data = await resp.json();
        if (data?.success && Array.isArray(data.folders)) {
            _queueWizardState.allFolders = data.folders;
            return data.folders;
        }
    } catch (_) { }
    if (Array.isArray(oneDriveData?.niches) && oneDriveData.niches.length > 0) {
        _queueWizardState.allFolders = oneDriveData.niches.map(n => ({ name: n.name }));
        return _queueWizardState.allFolders;
    }
    return [];
}

async function resolveAutoOneDrivePackForTask(task, campObj) {
    const campaignId = campObj?.id || '';
    if (campaignId && typeof getCachedLinkedPackObj === 'function') {
        const alreadyCached = getCachedLinkedPackObj(campaignId);
        if (alreadyCached) return { pack: alreadyCached, candidates: [alreadyCached] };
    }
    if (campaignId && typeof campaignCreativesMap === 'object' && campaignCreativesMap[campaignId]?.niche_pack && typeof ensureLinkedPackHydrated === 'function') {
        const hydrated = await ensureLinkedPackHydrated(campaignId, false);
        if (hydrated) return { pack: hydrated, candidates: [hydrated] };
    }

    const nicheCandidates = Array.from(new Set([
        task?.niche,
        campObj ? extractNicheFromCampaign(campObj.name || '') : ''
    ].map(s => String(s || '').trim()).filter(Boolean)));

    for (const q of nicheCandidates) {
        const packs = await searchOneDriveCandidatePacksIsolated(q, false);
        if (packs.length > 0) {
            const preferred = packs.find(p => _dqNorm(p.block || '') === 'a' || _dqNorm(p.block || '') === 'bloco a') || packs[0];
            return { pack: preferred, candidates: packs };
        }
    }
    return { pack: null, candidates: [] };
}

function buildMissingCountriesForBlock(blockId, adsetsList, campaignId, adsetObj, packObj) {
    const blk = META_COUNTRY_BLOCKS?.[blockId];
    if (!blk) return [];
    const baseLang = adsetObj ? detectAdSetLanguage(adsetObj) : 'pt';
    const out = [];
    (blk.countries || []).forEach(c => {
        if (findExistingAdSetForCountry(c, adsetsList)) return;
        const lang = getCountryBlockLangCode(c, blk, baseLang);
        const cr = isCreativeReadyForLang(campaignId, adsetObj, lang, packObj);
        out.push({
            ...c,
            _blockId: blockId,
            _blockTitle: blk.title,
            _blockLangCode: blk.langCode,
            _resolvedLang: lang,
            _creativeReady: Boolean(cr.ready),
            _checked: true
        });
    });
    return out;
}

function computeWizardCountriesForTask(task, campaignId, adsetObj, adsetsList, packObj, blockOverride = null) {
    const spec = task?.actionSpec || {};
    const preserved = task?.approvedConfig?.countriesToDuplicate;
    if (!blockOverride && Array.isArray(preserved) && preserved.length > 0) {
        const remaining = preserved.filter(c => !findExistingAdSetForCountry(c, adsetsList));
        if (remaining.length > 0) {
            const baseLang = adsetObj ? detectAdSetLanguage(adsetObj) : 'pt';
            return {
                blockMode: remaining[0]._blockId || 'BLOCO-01',
                countries: remaining.map(c => {
                    const blk = META_COUNTRY_BLOCKS?.[c._blockId] || { langCode: c._blockLangCode };
                    const lang = getCountryBlockLangCode(c, blk, baseLang);
                    const cr = isCreativeReadyForLang(campaignId, adsetObj, lang, packObj);
                    return {
                        ...c,
                        _resolvedLang: lang,
                        _creativeReady: Boolean(cr.ready),
                        _checked: true
                    };
                }),
                reason: `${remaining.length} país(es) restante(s) preservado(s) para retomada/conferência.`
            };
        }
    }

    const blockIds = Object.keys(META_COUNTRY_BLOCKS || {}).filter(id => id !== 'BLOCO-OBS');
    if (blockOverride && blockOverride !== 'ranked' && META_COUNTRY_BLOCKS?.[blockOverride]) {
        const list = buildMissingCountriesForBlock(blockOverride, adsetsList, campaignId, adsetObj, packObj);
        return {
            blockMode: blockOverride,
            countries: list,
            reason: `${list.length} país(es) faltante(s) em ${META_COUNTRY_BLOCKS[blockOverride].title}.`
        };
    }

    if (spec.hasBloco && !blockOverride) {
        let bestReady = null;
        let firstIncomplete = null;
        blockIds.forEach(bId => {
            const st = getBlockStats(bId, adsetsList);
            const cr = getBlockCreativeSummary(bId, campaignId, adsetObj, packObj);
            if (!st.isComplete) {
                if (!firstIncomplete) firstIncomplete = bId;
                if (!bestReady && (cr.status === 'ok' || cr.status === 'partial')) bestReady = bId;
            }
        });
        const chosen = bestReady || firstIncomplete || 'BLOCO-01';
        const list = buildMissingCountriesForBlock(chosen, adsetsList, campaignId, adsetObj, packObj);
        return {
            blockMode: chosen,
            countries: list,
            reason: `${META_COUNTRY_BLOCKS[chosen]?.title || chosen}: ${list.length} país(es) faltante(s).`
        };
    }

    const targetCount = spec.countriesCount > 0 ? spec.countriesCount : 5;
    const baseLang = adsetObj ? detectAdSetLanguage(adsetObj) : 'pt';
    const candidates = [];
    blockIds.forEach((bId, bIdx) => {
        const blk = META_COUNTRY_BLOCKS[bId];
        (blk?.countries || []).forEach((c, cIdx) => {
            if (findExistingAdSetForCountry(c, adsetsList)) return;
            const cLang = getCountryBlockLangCode(c, blk, baseLang);
            const crReady = Boolean(isCreativeReadyForLang(campaignId, adsetObj, cLang, packObj)?.ready);
            const isPriority = Boolean(c.priority);
            const score = (crReady ? 1000 : 0) + (isPriority ? 200 : 0) - bIdx * 10 - cIdx;
            candidates.push({
                ...c,
                _blockId: bId,
                _blockTitle: blk.title,
                _blockLangCode: blk.langCode,
                _resolvedLang: cLang,
                _creativeReady: crReady,
                _score: score,
                _checked: true
            });
        });
    });
    candidates.sort((a, b) => b._score - a._score);
    const picked = candidates.slice(0, Math.max(1, targetCount));
    return {
        blockMode: 'ranked',
        countries: picked,
        reason: picked.length > 0
            ? `${picked.length} país(es) prioritário(s)/pronto(s) selecionados.`
            : 'Todos os países dos blocos já existem nesta campanha.'
    };
}

function getNextPendingReviewTask(afterTaskId = '') {
    const tasks = dupQueueState.tasks || [];
    const pending = tasks.filter(t => getTaskQueueStatus(t) === 'pending_review');
    if (pending.length === 0) return null;
    if (!afterTaskId) return pending[0];
    const idx = pending.findIndex(t => t.id === afterTaskId);
    if (idx >= 0 && idx + 1 < pending.length) return pending[idx + 1];
    return pending[0];
}

async function openQueueReviewWizard(taskId = '') {
    if (!hasActiveMetaAuth()) {
        setDupQueueStatusMsg('🔑 Conecte o token da Meta antes de revisar a fila.', 'warn');
        return;
    }
    const targetTask = taskId
        ? (dupQueueState.tasks || []).find(t => t.id === taskId)
        : getNextPendingReviewTask();

    const box = document.getElementById('dup-queue-wizard-box');
    if (!targetTask) {
        _queueWizardState.open = false;
        if (box) box.classList.add('twod-hidden');
        const queuedN = (dupQueueState.tasks || []).filter(t => ['queued', 'running', 'waiting_quota'].includes(getTaskQueueStatus(t))).length;
        setDupQueueStatusMsg(queuedN > 0 ? `✅ Todos os itens foram revisados! ${queuedN} tarefa(s) na fila de execução.` : 'ℹ️ Não há tarefas pendentes aguardando revisão.', 'info');
        return;
    }

    _queueWizardState.open = true;
    _queueWizardState.loading = true;
    _queueWizardState.taskId = targetTask.id;
    _queueWizardState.loadError = '';
    _queueWizardState.showFolderPicker = false;
    _queueWizardState.taskKind = targetTask.actionSpec?.reactivate ? 'reactivate' : 'duplicate';
    _queueWizardState.reactivateCount = targetTask.actionSpec?.reactivate?.count || 10;
    _queueWizardState.scheduleMode = targetTask.approvedConfig?.launchChoice?.mode || 'instant';
    _queueWizardState.scheduleDt = targetTask.approvedConfig?.launchChoice?.scheduleLocalDt || getNextTargetTimeLocalInput('01:00');
    _queueWizardState.selectedPageOverride = targetTask.approvedConfig?.selectedPageOverride || 'auto';
    renderQueueReviewWizard();

    try {
        const matchedAcc = (targetTask.approvedConfig?.accountId && (metaState.accounts || []).find(a => a.id === targetTask.approvedConfig.accountId))
            || findMetaAccountForQueueTask(targetTask)
            || (metaState.accounts || [])[0]
            || null;
        _queueWizardState.accountId = matchedAcc?.id || '';

        if (!_queueWizardState.accountId) {
            throw new Error('Nenhuma Conta de Anúncios Meta carregada para vincular esta tarefa.');
        }

        const campaigns = await fetchAccountCampaignsIsolated(_queueWizardState.accountId, targetTask.postId);
        const postRe = new RegExp(`(?:^|[^0-9])${targetTask.postId}(?:$|[^0-9])`);
        const sortedCamps = [...campaigns].sort((a, b) => {
            const am = postRe.test(a.name || '') ? 1 : 0;
            const bm = postRe.test(b.name || '') ? 1 : 0;
            if (am !== bm) return bm - am;
            return scoreCampaignForQueueTarget(b, targetTask.campaignTarget || '') - scoreCampaignForQueueTarget(a, targetTask.campaignTarget || '');
        });
        _queueWizardState.campaigns = sortedCamps;

        const savedCampId = targetTask.approvedConfig?.campaignId;
        const bestCamp = (savedCampId && sortedCamps.find(c => c.id === savedCampId))
            || sortedCamps.find(c => postRe.test(c.name || ''))
            || sortedCamps[0]
            || null;

        await hydrateWizardCampaignContext(bestCamp?.id || '', targetTask, false);
    } catch (e) {
        _queueWizardState.loadError = e.message || String(e);
    } finally {
        _queueWizardState.loading = false;
        renderQueueReviewWizard();
        document.getElementById('dup-queue-wizard-box')?.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
    }
}

function syncWizardPreviewPackLang(packObj, baseAdSetObj) {
    if (!packObj) {
        _queueWizardState.previewPackLang = '';
        return;
    }
    const langs = Array.isArray(packObj.languages) && packObj.languages.length > 0
        ? packObj.languages
        : Object.keys(packObj.by_lang || {});
    if (langs.length === 0) {
        _queueWizardState.previewPackLang = '';
        return;
    }
    if (_queueWizardState.previewPackLang && langs.includes(_queueWizardState.previewPackLang)) {
        return;
    }
    const baseLang = (baseAdSetObj && typeof detectAdSetLanguage === 'function') ? detectAdSetLanguage(baseAdSetObj) : 'pt';
    const matched = (typeof findMatchingPackFolderLang === 'function') ? findMatchingPackFolderLang(langs, baseLang) : null;
    _queueWizardState.previewPackLang = matched || langs[0] || '';
}

async function loadWizardAdSetFbPreview(adsetId, accountId = '') {
    const seq = ++_queueWizardState.fbPreviewSeq;
    _queueWizardState.fbPreviewItems = [];
    _queueWizardState.fbPreviewError = '';

    if (!adsetId) {
        _queueWizardState.fbPreviewLoading = false;
        renderWizardFbPreviewBodyOnly();
        return;
    }

    const now = Date.now();
    const cached = _queueMetaCache.adsetPreviews[adsetId];
    if (cached && (now - cached.at) < 90000) {
        _queueWizardState.fbPreviewLoading = false;
        _queueWizardState.fbPreviewItems = cached.items;
        renderWizardFbPreviewBodyOnly();
        return;
    }

    _queueWizardState.fbPreviewLoading = true;
    renderWizardFbPreviewBodyOnly();
    try {
        if (typeof fetchAdSetCreativePreviewItems !== 'function') {
            _queueWizardState.fbPreviewItems = [];
            return;
        }
        const res = await fetchAdSetCreativePreviewItems(adsetId, accountId || _queueWizardState.accountId);
        if (seq !== _queueWizardState.fbPreviewSeq) return;
        const items = Array.isArray(res?.previewItems) ? res.previewItems : [];
        _queueMetaCache.adsetPreviews[adsetId] = { at: Date.now(), items };
        _queueWizardState.fbPreviewItems = items;
    } catch (e) {
        if (seq !== _queueWizardState.fbPreviewSeq) return;
        _queueWizardState.fbPreviewError = e.message || String(e);
    } finally {
        if (seq === _queueWizardState.fbPreviewSeq) {
            _queueWizardState.fbPreviewLoading = false;
            renderWizardFbPreviewBodyOnly();
        }
    }
}

function renderWizardFbPreviewBodyHtml() {
    if (_queueWizardState.fbPreviewLoading) {
        return '<div class="text-muted" style="font-size:12px; padding:10px;">⏳ Carregando prévia real do anúncio no Facebook...</div>';
    }
    if (_queueWizardState.fbPreviewError) {
        return `<div style="font-size:11.5px; color:#fca5a5; padding:8px;">⚠️ Falha ao carregar prévia: ${_dqEsc(_queueWizardState.fbPreviewError)}</div>`;
    }
    const items = _queueWizardState.fbPreviewItems || [];
    if (items.length === 0) {
        return '<div class="text-muted" style="font-size:12px; padding:8px;">Nenhum anúncio/criativo encontrado neste conjunto base.</div>';
    }
    const urlsCamp = typeof buildMetaAdsManagerUrls === 'function'
        ? buildMetaAdsManagerUrls({ accountId: _queueWizardState.accountId, campaignId: _queueWizardState.campaignId, adsetId: _queueWizardState.adsetId })
        : {};
    const cards = items.slice(0, 6).map((item, idx) => {
        const adUrls = typeof buildMetaAdsManagerUrls === 'function'
            ? buildMetaAdsManagerUrls({ accountId: _queueWizardState.accountId, campaignId: _queueWizardState.campaignId, adsetId: _queueWizardState.adsetId, adId: item.adId })
            : urlsCamp;
        const imgTag = item.thumbUrl
            ? `<img src="${_dqEsc(item.thumbUrl)}" alt="${_dqEsc(item.title)}" class="zoomable" onclick="openWizardFbThumbZoom(${idx})">`
            : `<div style="width:96px;height:96px;display:flex;align-items:center;justify-content:center;background:rgba(148,163,184,0.12);border-radius:6px;font-size:22px;">🎬</div>`;
        return `
            <div class="dup-queue-wiz-fb-card" title="${_dqEsc(item.title)}">
                ${imgTag}
                <div class="creative-thumb-title">${_dqEsc(item.title || `#${idx + 1}`)}</div>
                <span style="font-size:10px; color:${item.isActive ? '#34d399' : '#fbbf24'};">${item.isActive ? '🟢 Ativo' : '⏸️ Pausado'}</span>
                ${adUrls.adUrl ? `<a href="${_dqEsc(adUrls.adUrl)}" target="_blank" rel="noopener noreferrer" style="font-size:10.5px; color:#93c5fd; text-decoration:none;">📢 Abrir ↗</a>` : ''}
            </div>
        `;
    }).join('');
    return `<div class="dup-queue-wiz-preview-thumbs">${cards}</div>`;
}

function openWizardFbThumbZoom(idx) {
    const item = (_queueWizardState.fbPreviewItems || [])[idx];
    if (!item || !item.thumbUrl || typeof openThumbZoomModal !== 'function') return;
    openThumbZoomModal(item.thumbUrl, `Facebook Ads: ${item.title || 'Anúncio'}`, `Creative ID: ${item.creativeId || '-'}`);
}

function renderWizardFbPreviewBodyOnly() {
    const bodyEl = document.getElementById('wiz-fb-preview-body');
    if (bodyEl) {
        bodyEl.innerHTML = renderWizardFbPreviewBodyHtml();
    }
}

function populateWizardOneDriveThumbDom() {
    const row = document.getElementById('wiz-od-thumbs-row');
    if (!row || !_queueWizardState.packObj) return;
    if (typeof renderPackCardThumbs === 'function') {
        renderPackCardThumbs(row, _queueWizardState.packObj, _queueWizardState.previewPackLang || '');
    }
}

function selectWizardPreviewLang(lang) {
    _queueWizardState.previewPackLang = lang || '';
    renderQueueReviewWizard();
}

function selectWizardPreviewLangAt(idx) {
    const p = _queueWizardState.packObj;
    const langs = p
        ? (Array.isArray(p.languages) && p.languages.length > 0 ? p.languages : Object.keys(p.by_lang || {}))
        : [];
    if (langs[idx] !== undefined) selectWizardPreviewLang(langs[idx]);
}

function pickWizardOneDriveFolderAt(idx) {
    const f = (_queueWizardState.allFolders || [])[idx];
    if (f && f.name) pickWizardOneDriveFolder(f.name);
}

async function linkWizardSelectedPackNow() {
    if (!_queueWizardState.campaignId || !_queueWizardState.packObj) return;
    const campObj = (_queueWizardState.campaigns || []).find(c => c.id === _queueWizardState.campaignId) || null;
    if (typeof linkCampaignToPack === 'function') {
        await linkCampaignToPack(_queueWizardState.campaignId, _queueWizardState.packObj, {
            accountId: _queueWizardState.accountId,
            campaignName: campObj?.name || ''
        });
    }
    const task = (dupQueueState.tasks || []).find(t => t.id === _queueWizardState.taskId);
    const baseAdSetObj = _queueWizardState.adsets.find(a => a.id === _queueWizardState.adsetId) || null;
    if (task && _queueWizardState.taskKind === 'duplicate') {
        const calc = computeWizardCountriesForTask(task, _queueWizardState.campaignId, baseAdSetObj, _queueWizardState.adsets, _queueWizardState.packObj, _queueWizardState.selectedBlockId);
        _queueWizardState.selectedCountries = calc.countries;
    }
    renderQueueReviewWizard();
}

async function hydrateWizardCampaignContext(campaignId, taskObj = null, reRender = true) {
    const task = taskObj || (dupQueueState.tasks || []).find(t => t.id === _queueWizardState.taskId);
    _queueWizardState.campaignId = campaignId || '';
    _queueWizardState.searchQueryInput = task?.niche || '';
    if (!campaignId) {
        _queueWizardState.adsets = [];
        _queueWizardState.adsetId = '';
        _queueWizardState.selectedCountries = [];
        _queueWizardState.fbPreviewItems = [];
        _queueWizardState.fbPreviewLoading = false;
        if (reRender) renderQueueReviewWizard();
        return;
    }

    const campObj = (_queueWizardState.campaigns || []).find(c => c.id === campaignId);
    if (!_queueWizardState.searchQueryInput && campObj && typeof extractNicheFromCampaign === 'function') {
        _queueWizardState.searchQueryInput = extractNicheFromCampaign(campObj.name || '');
    }
    const [adsets, pages, packRes] = await Promise.all([
        fetchCampaignAdSetsIsolated(campaignId, false),
        (typeof loadDupPromotePages === 'function' ? loadDupPromotePages(_queueWizardState.accountId).catch(() => []) : Promise.resolve([])),
        resolveAutoOneDrivePackForTask(task, campObj)
    ]);

    _queueWizardState.adsets = adsets;
    _queueWizardState.promotePages = Array.isArray(pages) ? pages : [];
    _queueWizardState.pausedAdSetsCount = adsets.filter(a => a.status === 'PAUSED').length;

    const savedAdSetId = task?.approvedConfig?.adsetId;
    const baseAdSet = (savedAdSetId && adsets.find(a => a.id === savedAdSetId)) || pickBestBaseAdSetForQueue(adsets);
    _queueWizardState.adsetId = baseAdSet?.id || '';
    _queueWizardState.packObj = packRes.pack;
    _queueWizardState.candidatePacks = packRes.candidates || [];
    _queueWizardState.previewPackLang = '';
    syncWizardPreviewPackLang(packRes.pack, baseAdSet);

    if (_queueWizardState.taskKind === 'duplicate') {
        const calc = computeWizardCountriesForTask(task, campaignId, baseAdSet, adsets, packRes.pack, null);
        _queueWizardState.selectedBlockId = calc.blockMode;
        _queueWizardState.selectedCountries = calc.countries;
    } else {
        _queueWizardState.selectedCountries = [];
    }

    loadWizardAdSetFbPreview(_queueWizardState.adsetId, _queueWizardState.accountId);

    if (reRender) renderQueueReviewWizard();
}

function renderQueueReviewWizard() {
    const box = document.getElementById('dup-queue-wizard-box');
    if (!box) return;
    if (!_queueWizardState.open) {
        box.classList.add('twod-hidden');
        box.innerHTML = '';
        return;
    }
    box.classList.remove('twod-hidden');

    const task = (dupQueueState.tasks || []).find(t => t.id === _queueWizardState.taskId);
    if (!task) {
        _queueWizardState.open = false;
        box.classList.add('twod-hidden');
        return;
    }

    const pendingTotal = (dupQueueState.tasks || []).filter(t => getTaskQueueStatus(t) === 'pending_review').length;
    const headerTitle = `🧭 Revisão Guiada — [${_dqEsc(task.site)}] Post ${_dqEsc(task.postId)} ${task.campaignTarget ? `(${_dqEsc(task.campaignTarget)})` : ''}`;

    if (_queueWizardState.loading) {
        box.innerHTML = `
            <div class="dup-queue-wizard-head">
                <div>
                    <strong style="font-size:14px; color:#f8fafc;">${headerTitle}</strong>
                    <div class="text-muted" style="font-size:12px; margin-top:3px;">Ação da fila: ${_dqEsc(task.rawAction)}${task.niche ? ` • Nicho: ${_dqEsc(task.niche)}` : ''}</div>
                </div>
                <button type="button" class="btn btn-outline btn-sm" onclick="closeQueueReviewWizard()">✕ Fechar</button>
            </div>
            <div style="padding:18px; text-align:center; color:#93c5fd; font-size:13px;">
                ⏳ Consultando Conta, Campanha, Conjuntos e Criativos do OneDrive sem interferir na fila em execução...
            </div>
        `;
        return;
    }

    const accOpts = (metaState.accounts || []).map(a =>
        `<option value="${_dqEsc(a.id)}" ${a.id === _queueWizardState.accountId ? 'selected' : ''}>${_dqEsc(a.name)}</option>`
    ).join('');

    const campOpts = _queueWizardState.campaigns.length > 0
        ? _queueWizardState.campaigns.map(c => `<option value="${_dqEsc(c.id)}" ${c.id === _queueWizardState.campaignId ? 'selected' : ''}>${c.status === 'ACTIVE' ? '🟢' : '⏸️'} ${_dqEsc(c.name)}</option>`).join('')
        : '<option value="">Nenhuma campanha encontrada nesta conta</option>';

    const errBanner = _queueWizardState.loadError
        ? `<div style="margin-bottom:10px; padding:9px 12px; border-radius:8px; background:rgba(239,68,68,0.16); border:1px solid rgba(239,68,68,0.45); color:#fecaca; font-size:12px;">⚠️ ${_dqEsc(_queueWizardState.loadError)}</div>`
        : '';

    const campObj = (_queueWizardState.campaigns || []).find(c => c.id === _queueWizardState.campaignId) || null;
    let actionDetailsHtml = '';
    const baseAdSetForReactivate = pickBestBaseAdSetForQueue(_queueWizardState.adsets || []) || _queueWizardState.adsets?.[0] || null;
    if (_queueWizardState.taskKind === 'reactivate') {
        const pausedSets = (_queueWizardState.adsets || []).filter(a => a.status === 'PAUSED');
        const preview = pausedSets.slice(0, 8).map(a => `<span class="dup-queue-niche-pill">⏸️ ${_dqEsc(a.name)}</span>`).join(' ');
        actionDetailsHtml = `
            <div class="dup-queue-wizard-section" style="grid-column: 1 / -1;">
                <label class="wiz-lbl">▶️ Reativar Conjuntos Pausados (não precisa de vídeo)</label>
                <div style="display:flex; gap:10px; align-items:center; flex-wrap:wrap; margin-bottom:8px;">
                    <span>Pausados encontrados na campanha: <strong>${pausedSets.length}</strong></span>
                    <label style="font-size:12px;">Quantidade para ligar em ACTIVE:
                        <input type="text" id="wiz-reactivate-count" class="twod-input" style="width:90px; display:inline-block; padding:4px 8px; margin-left:4px;" value="${_dqEsc(String(_queueWizardState.reactivateCount))}" oninput="onWizardReactivateCountInput(this.value)">
                    </label>
                    <span class="text-muted" style="font-size:11.5px;">(digite número ex: <code>5</code>, <code>10</code> ou <code>all</code>)</span>
                </div>
                <div style="display:flex; gap:5px; flex-wrap:wrap;">${preview || '<span class="text-muted">Nenhum conjunto PAUSED nesta campanha.</span>'}</div>
            </div>
            <div class="dup-queue-wizard-section" style="grid-column: 1 / -1;">
                <label class="wiz-lbl">📘 Prévia da Campanha (${_dqEsc(baseAdSetForReactivate?.name || 'Conjunto Base')})</label>
                <div id="wiz-fb-preview-body">${renderWizardFbPreviewBodyHtml()}</div>
            </div>
        `;
    } else {
        const adsetOpts = _queueWizardState.adsets.length > 0
            ? _queueWizardState.adsets.map(a => {
                const l = detectAdSetLanguage(a).toUpperCase();
                return `<option value="${_dqEsc(a.id)}" ${a.id === _queueWizardState.adsetId ? 'selected' : ''}>${a.status === 'ACTIVE' ? '🟢' : '⏸️'} [${l}] ${_dqEsc(a.name)}</option>`;
            }).join('')
            : '<option value="">Nenhum conjunto base</option>';

        const baseAdSetObj = _queueWizardState.adsets.find(a => a.id === _queueWizardState.adsetId) || null;
        const baseLang = baseAdSetObj ? detectAdSetLanguage(baseAdSetObj) : 'pt';
        const checkedCountries = _queueWizardState.selectedCountries.filter(c => c._checked);
        const needDiffLangs = Array.from(new Set(checkedCountries.map(c => c._resolvedLang).filter(l => l && l !== baseLang)));
        const missingVideoLangs = needDiffLangs.filter(l => {
            const pRes = isCreativeReadyForLang(_queueWizardState.campaignId, baseAdSetObj, l, _queueWizardState.packObj);
            return !pRes.ready;
        });

        const packNameLabel = _queueWizardState.packObj
            ? `✅ <strong>${_dqEsc(_queueWizardState.packObj.name)}</strong> (${(_queueWizardState.packObj.languages || []).join(', ') || 'OneDrive'})`
            : (needDiffLangs.length === 0
                ? 'ℹ️ Mesmo idioma do conjunto base (clonagem direta sem vídeo extra).'
                : '<span style="color:#fbbf24;">⚠️ Nenhum pacote OneDrive vinculado automaticamente. Busque abaixo:</span>');

        const candOpts = (_queueWizardState.candidatePacks || []).map((p, idx) =>
            `<option value="${idx}" ${_queueWizardState.packObj && (_queueWizardState.packObj.pack_id || _queueWizardState.packObj.name) === (p.pack_id || p.name) ? 'selected' : ''}>📁 ${_dqEsc(p.name)}${p.block ? ` [Bloco ${p.block}]` : ''} (${(p.languages || []).join(', ')})</option>`
        ).join('');

        const blockIds = Object.keys(META_COUNTRY_BLOCKS || {}).filter(id => id !== 'BLOCO-OBS');
        const blockOpts = [
            `<option value="ranked" ${_queueWizardState.selectedBlockId === 'ranked' ? 'selected' : ''}>⭐ Seleção Automática (${task.actionSpec?.countriesCount || 5} países prioritários)</option>`,
            ...blockIds.map(bId => `<option value="${_dqEsc(bId)}" ${_queueWizardState.selectedBlockId === bId ? 'selected' : ''}>${_dqEsc(META_COUNTRY_BLOCKS[bId].title)}</option>`)
        ].join('');

        const countryChipsHtml = _queueWizardState.selectedCountries.length > 0
            ? _queueWizardState.selectedCountries.map((c, idx) => {
                const videoMark = c._resolvedLang === baseLang ? '🎯' : (c._creativeReady ? '🎬' : '⏳');
                return `
                    <label class="dup-queue-wiz-country-pill ${c._checked ? '' : 'is-unchecked'}" title="Idioma: ${(c._resolvedLang || '').toUpperCase()} (${c._creativeReady || c._resolvedLang === baseLang ? 'Criativo OK' : 'Sem vídeo'})">
                        <input type="checkbox" ${c._checked ? 'checked' : ''} onchange="toggleWizardCountryAt(${idx}, this.checked)">
                        <span>${videoMark} ${_dqEsc(c.adSetName)}</span>
                    </label>
                `;
            }).join('')
            : '<div class="text-muted" style="font-size:12px;">Todos os países deste bloco já foram criados nesta campanha.</div>';

        const pageOpts = [
            '<option value="auto">🤖 Automática (do anúncio base + fallback autorizado)</option>',
            ...(_queueWizardState.promotePages || []).map(pg =>
                `<option value="${_dqEsc(pg.id)}" ${String(_queueWizardState.selectedPageOverride) === String(pg.id) ? 'selected' : ''}>📄 ${_dqEsc(pg.name)} (${_dqEsc(pg.id)})</option>`
            )
        ].join('');

        const savedLink = (typeof campaignCreativesMap === 'object' && campaignCreativesMap[_queueWizardState.campaignId]) || null;
        const isCurrentPackLinked = Boolean(
            _queueWizardState.packObj && savedLink && (
                (savedLink.pack_id && _queueWizardState.packObj.pack_id && savedLink.pack_id === _queueWizardState.packObj.pack_id)
                || savedLink.niche_pack === _queueWizardState.packObj.name
            )
        );
        const packLangs = _queueWizardState.packObj
            ? (Array.isArray(_queueWizardState.packObj.languages) && _queueWizardState.packObj.languages.length > 0
                ? _queueWizardState.packObj.languages
                : Object.keys(_queueWizardState.packObj.by_lang || {}))
            : [];
        syncWizardPreviewPackLang(_queueWizardState.packObj, baseAdSetObj);
        const matchedBaseFolderLang = (packLangs.length > 0 && typeof findMatchingPackFolderLang === 'function')
            ? findMatchingPackFolderLang(packLangs, baseLang)
            : null;
        const packLangPillsHtml = packLangs.map((l, idx) => {
            const selected = l === _queueWizardState.previewPackLang;
            return `<button type="button" class="lang-pill ready clickable ${selected ? 'selected' : ''}" onclick="selectWizardPreviewLangAt(${idx})">${l === matchedBaseFolderLang ? '🎯' : '🟢'} ${_dqEsc(l)}</button>`;
        }).join('');

        actionDetailsHtml = `
            <div class="dup-queue-wizard-section">
                <label class="wiz-lbl">📦 Conjunto Base (${baseLang.toUpperCase()}) &amp; Página</label>
                <select class="twod-select" style="margin-bottom:8px; font-size:12.5px;" onchange="onWizardAdSetChanged(this.value)">${adsetOpts}</select>
                <select class="twod-select" style="font-size:12px;" onchange="_queueWizardState.selectedPageOverride = this.value">${pageOpts}</select>
            </div>
            <div class="dup-queue-wizard-section">
                <label class="wiz-lbl">⏰ Quando Iniciar na Fila</label>
                <select class="twod-select" style="font-size:12.5px; margin-bottom:6px;" onchange="onWizardScheduleModeChanged(this.value)">
                    <option value="instant" ${_queueWizardState.scheduleMode === 'instant' ? 'selected' : ''}>⚡ Ligar Agora (ACTIVE imediato)</option>
                    <option value="paused" ${_queueWizardState.scheduleMode === 'paused' ? 'selected' : ''}>⏸️ Criar Pausado (PAUSED)</option>
                    <option value="scheduled" ${_queueWizardState.scheduleMode === 'scheduled' ? 'selected' : ''}>🌙 Programar Horário (ex: 01:00)</option>
                </select>
                <div id="wiz-sched-dt-wrap" class="${_queueWizardState.scheduleMode === 'scheduled' ? '' : 'twod-hidden'}" style="display:flex; gap:6px; align-items:center;">
                    <input type="datetime-local" id="wiz-schedule-dt" class="twod-input" style="font-size:12px; padding:4px 8px;" value="${_dqEsc(_queueWizardState.scheduleDt)}" onchange="_queueWizardState.scheduleDt = this.value">
                    <button type="button" class="btn-chip" onclick="applyWizardTimePreset('01:00')">01:00</button>
                    <button type="button" class="btn-chip" onclick="applyWizardTimePreset('04:00')">04:00</button>
                </div>
            </div>
            <div class="dup-queue-wiz-compare-grid">
                <div class="dup-queue-wizard-section" id="wiz-fb-preview-card">
                    <label class="wiz-lbl">📘 Prévia da Campanha (Facebook Ads)</label>
                    <div class="text-muted" style="font-size:11.5px; margin-bottom:4px;">Conjunto: <strong>${_dqEsc(baseAdSetObj?.name || 'Selecione um conjunto')}</strong> (${baseLang.toUpperCase()}) • clique para ampliar</div>
                    <div id="wiz-fb-preview-body">${renderWizardFbPreviewBodyHtml()}</div>
                </div>
                <div class="dup-queue-wizard-section" id="wiz-od-preview-card">
                    <div style="display:flex; justify-content:space-between; align-items:center; gap:8px; flex-wrap:wrap; margin-bottom:4px;">
                        <label class="wiz-lbl" style="margin:0;">☁️ Prévia do OneDrive (Nicho: ${_dqEsc(task.niche || (campObj ? extractNicheFromCampaign(campObj.name || '') : ''))})</label>
                        ${_queueWizardState.packObj ? (
                            isCurrentPackLinked
                                ? '<span class="studio-mini-badge ok">✅ Vinculado</span>'
                                : '<button type="button" class="btn btn-primary btn-sm" style="padding:3px 9px; font-size:11px;" onclick="linkWizardSelectedPackNow()">📌 Vincular este Pacote</button>'
                        ) : ''}
                    </div>
                    <div style="margin-bottom:6px; font-size:12px;">${packNameLabel}</div>
                    <div style="display:flex; gap:6px; flex-wrap:wrap; align-items:center;">
                        <input type="text" id="wiz-onedrive-search" class="twod-input" style="flex:1; min-width:150px; padding:5px 9px; font-size:12px;" placeholder="Buscar outra pasta (ex: InternetSatelite 20.11)..." value="${_dqEsc(_queueWizardState.searchQueryInput || task.niche || '')}" oninput="_queueWizardState.searchQueryInput = this.value">
                        <button type="button" class="btn btn-secondary btn-sm" onclick="searchWizardOneDrivePacks()">🔎 Buscar</button>
                        <button type="button" class="btn btn-outline btn-sm" onclick="listWizardAllOneDriveFolders()">📂 Pastas</button>
                    </div>
                    ${_queueWizardState.candidatePacks.length > 0 ? `<div style="margin-top:6px;"><select class="twod-select" style="padding:5px 8px; font-size:12px;" onchange="selectWizardCandidatePack(this.value)">${candOpts}</select></div>` : ''}
                    ${_queueWizardState.showFolderPicker && _queueWizardState.allFolders.length > 0 ? `
                        <div style="margin-top:8px; max-height:110px; overflow-y:auto; display:flex; flex-wrap:wrap; gap:5px; padding:6px; background:rgba(15,23,42,0.55); border-radius:7px;">
                            ${_queueWizardState.allFolders.map((f, fIdx) => `<button type="button" class="btn-chip" onclick="pickWizardOneDriveFolderAt(${fIdx})">📁 ${_dqEsc(f.name)}</button>`).join('')}
                        </div>
                    ` : ''}
                    ${packLangPillsHtml ? `<div class="candidate-pack-langs" style="margin-top:8px;">${packLangPillsHtml}</div>` : ''}
                    ${_queueWizardState.packObj ? `<div id="wiz-od-thumbs-row" class="candidate-pack-thumbs" style="margin-top:6px;"></div>` : ''}
                    ${missingVideoLangs.length > 0 ? `<div style="margin-top:6px; font-size:11.5px; color:#fbbf24;">⚠️ Faltam vídeos prontos para idioma(s): <strong>${missingVideoLangs.map(l => l.toUpperCase()).join(', ')}</strong>.</div>` : ''}
                </div>
            </div>
            <div class="dup-queue-wizard-section" style="grid-column: 1 / -1;">
                <div style="display:flex; justify-content:space-between; align-items:center; gap:8px; flex-wrap:wrap; margin-bottom:6px;">
                    <label class="wiz-lbl" style="margin:0;">🌍 Países para Duplicar (${checkedCountries.length} selecionado(s))</label>
                    <select class="twod-select" style="max-width:300px; padding:4px 8px; font-size:12px;" onchange="onWizardBlockChanged(this.value)">${blockOpts}</select>
                </div>
                <div class="dup-queue-wizard-countries">${countryChipsHtml}</div>
            </div>
        `;
    }

    const prevErrNote = task.errorInfo?.message
        ? `<div style="margin-bottom:10px; padding:8px 12px; border-radius:8px; background:rgba(245,158,11,0.14); border:1px solid rgba(245,158,11,0.4); color:#fde68a; font-size:12px;">🔁 <strong>Reverificando erro anterior (${_dqEsc(task.errorInfo.time || '')}):</strong> ${_dqEsc(task.errorInfo.message)}</div>`
        : '';

    box.innerHTML = `
        <div class="dup-queue-wizard-head">
            <div>
                <strong style="font-size:14px; color:#f8fafc;">${headerTitle}</strong>
                <div class="text-muted" style="font-size:12px; margin-top:3px;">
                    Pedido: <strong>${_dqEsc(task.rawAction)}</strong> • Faltam revisar: <strong>${pendingTotal}</strong>
                </div>
            </div>
            <button type="button" class="btn btn-outline btn-sm" onclick="closeQueueReviewWizard()">✕ Fechar Assistente</button>
        </div>
        ${errBanner}
        ${prevErrNote}
        <div class="dup-queue-wizard-grid">
            <div class="dup-queue-wizard-section">
                <label class="wiz-lbl">🏦 Conta de Anúncios</label>
                <select class="twod-select" style="font-size:12.5px;" onchange="onWizardAccountChanged(this.value)">${accOpts}</select>
            </div>
            <div class="dup-queue-wizard-section">
                <label class="wiz-lbl">🎯 Campanha de Destino</label>
                <select class="twod-select" style="font-size:12.5px;" onchange="onWizardCampaignChanged(this.value)">${campOpts}</select>
            </div>
            ${actionDetailsHtml}
        </div>
        <div class="dup-queue-wizard-footer">
            <div style="display:flex; gap:8px; flex-wrap:wrap;">
                <button type="button" class="btn btn-outline btn-sm" onclick="skipQueueReviewItem()">⏭️ Pular p/ Depois</button>
                <button type="button" class="btn btn-outline btn-sm" onclick="ignoreQueueTaskFromWizard()">🚫 Ignorar Item</button>
            </div>
            <div style="display:flex; gap:8px; flex-wrap:wrap;">
                <button type="button" class="btn btn-primary" onclick="approveQueueReviewItem(true)">✅ OK — Mandar pra Fila &amp; Próximo ➔</button>
            </div>
        </div>
    `;
    populateWizardOneDriveThumbDom();
}

function closeQueueReviewWizard() {
    _queueWizardState.open = false;
    renderQueueReviewWizard();
}

async function onWizardAccountChanged(accountId) {
    _queueWizardState.accountId = accountId;
    _queueWizardState.loading = true;
    renderQueueReviewWizard();
    try {
        const task = (dupQueueState.tasks || []).find(t => t.id === _queueWizardState.taskId);
        const campaigns = await fetchAccountCampaignsIsolated(accountId, task?.postId || '');
        const postRe = task?.postId ? new RegExp(`(?:^|[^0-9])${task.postId}(?:$|[^0-9])`) : null;
        _queueWizardState.campaigns = [...campaigns].sort((a, b) => {
            const am = postRe && postRe.test(a.name || '') ? 1 : 0;
            const bm = postRe && postRe.test(b.name || '') ? 1 : 0;
            if (am !== bm) return bm - am;
            return scoreCampaignForQueueTarget(b, task?.campaignTarget || '') - scoreCampaignForQueueTarget(a, task?.campaignTarget || '');
        });
        const bestCamp = _queueWizardState.campaigns[0] || null;
        await hydrateWizardCampaignContext(bestCamp?.id || '', task, false);
    } finally {
        _queueWizardState.loading = false;
        renderQueueReviewWizard();
    }
}

async function onWizardCampaignChanged(campaignId) {
    _queueWizardState.loading = true;
    renderQueueReviewWizard();
    try {
        await hydrateWizardCampaignContext(campaignId, null, false);
    } finally {
        _queueWizardState.loading = false;
        renderQueueReviewWizard();
    }
}

function onWizardAdSetChanged(adsetId) {
    _queueWizardState.adsetId = adsetId;
    const task = (dupQueueState.tasks || []).find(t => t.id === _queueWizardState.taskId);
    const adsetObj = _queueWizardState.adsets.find(a => a.id === adsetId) || null;
    if (_queueWizardState.packObj) {
        _queueWizardState.previewPackLang = '';
        syncWizardPreviewPackLang(_queueWizardState.packObj, adsetObj);
    }
    if (_queueWizardState.taskKind === 'duplicate') {
        const calc = computeWizardCountriesForTask(task, _queueWizardState.campaignId, adsetObj, _queueWizardState.adsets, _queueWizardState.packObj, _queueWizardState.selectedBlockId);
        _queueWizardState.selectedCountries = calc.countries;
    }
    loadWizardAdSetFbPreview(adsetId, _queueWizardState.accountId);
    renderQueueReviewWizard();
}

function onWizardBlockChanged(blockId) {
    _queueWizardState.selectedBlockId = blockId;
    const task = (dupQueueState.tasks || []).find(t => t.id === _queueWizardState.taskId);
    const adsetObj = _queueWizardState.adsets.find(a => a.id === _queueWizardState.adsetId) || null;
    const calc = computeWizardCountriesForTask(task, _queueWizardState.campaignId, adsetObj, _queueWizardState.adsets, _queueWizardState.packObj, blockId);
    _queueWizardState.selectedCountries = calc.countries;
    renderQueueReviewWizard();
}

function toggleWizardCountryAt(idx, checked) {
    if (_queueWizardState.selectedCountries[idx]) {
        _queueWizardState.selectedCountries[idx]._checked = Boolean(checked);
    }
    renderQueueReviewWizard();
}

function onWizardReactivateCountInput(val) {
    const clean = String(val || '').trim().toLowerCase();
    if (clean === 'all' || clean === 'todos') {
        _queueWizardState.reactivateCount = 'all';
    } else {
        const n = parseInt(clean, 10);
        if (n > 0) _queueWizardState.reactivateCount = n;
    }
}

function onWizardScheduleModeChanged(mode) {
    _queueWizardState.scheduleMode = mode || 'instant';
    if (_queueWizardState.scheduleMode === 'scheduled' && !_queueWizardState.scheduleDt) {
        _queueWizardState.scheduleDt = getNextTargetTimeLocalInput('01:00');
    }
    renderQueueReviewWizard();
}

function applyWizardTimePreset(hhmm) {
    _queueWizardState.scheduleMode = 'scheduled';
    _queueWizardState.scheduleDt = getNextTargetTimeLocalInput(hhmm || '01:00');
    renderQueueReviewWizard();
}

async function searchWizardOneDrivePacks(customQuery = null) {
    const q = customQuery !== null ? String(customQuery).trim() : (document.getElementById('wiz-onedrive-search')?.value || '').trim();
    if (!q) {
        await listWizardAllOneDriveFolders();
        return;
    }
    _queueWizardState.loadError = '';
    const packs = await searchOneDriveCandidatePacksIsolated(q, true);
    if (packs.length > 0) {
        _queueWizardState.candidatePacks = packs;
        _queueWizardState.packObj = packs[0];
        _queueWizardState.previewPackLang = '';
        _queueWizardState.showFolderPicker = false;
        const task = (dupQueueState.tasks || []).find(t => t.id === _queueWizardState.taskId);
        const adsetObj = _queueWizardState.adsets.find(a => a.id === _queueWizardState.adsetId) || null;
        syncWizardPreviewPackLang(packs[0], adsetObj);
        if (_queueWizardState.taskKind === 'duplicate') {
            const calc = computeWizardCountriesForTask(task, _queueWizardState.campaignId, adsetObj, _queueWizardState.adsets, _queueWizardState.packObj, _queueWizardState.selectedBlockId);
            _queueWizardState.selectedCountries = calc.countries;
        }
    } else {
        _queueWizardState.loadError = `Nenhum pacote encontrado no OneDrive para "${q}". Tente outro termo ou clique em "📂 Listar Pastas".`;
    }
    renderQueueReviewWizard();
}

async function listWizardAllOneDriveFolders() {
    _queueWizardState.loadError = '';
    const folders = await listOneDriveFoldersForWizard(false);
    if (folders.length === 0) {
        _queueWizardState.loadError = 'Nenhuma pasta encontrada no OneDrive (verifique a conexão nas Configurações).';
    } else {
        _queueWizardState.showFolderPicker = !_queueWizardState.showFolderPicker;
    }
    renderQueueReviewWizard();
}

async function pickWizardOneDriveFolder(folderName) {
    const inp = document.getElementById('wiz-onedrive-search');
    if (inp) inp.value = folderName;
    await searchWizardOneDrivePacks(folderName);
}

function selectWizardCandidatePack(idxStr) {
    const pack = _queueWizardState.candidatePacks[parseInt(idxStr, 10)];
    if (!pack) return;
    _queueWizardState.packObj = pack;
    _queueWizardState.previewPackLang = '';
    const task = (dupQueueState.tasks || []).find(t => t.id === _queueWizardState.taskId);
    const adsetObj = _queueWizardState.adsets.find(a => a.id === _queueWizardState.adsetId) || null;
    syncWizardPreviewPackLang(pack, adsetObj);
    if (_queueWizardState.taskKind === 'duplicate') {
        const calc = computeWizardCountriesForTask(task, _queueWizardState.campaignId, adsetObj, _queueWizardState.adsets, _queueWizardState.packObj, _queueWizardState.selectedBlockId);
        _queueWizardState.selectedCountries = calc.countries;
    }
    renderQueueReviewWizard();
}

function buildWizardLaunchChoice() {
    if (_queueWizardState.scheduleMode === 'scheduled') {
        const dtVal = (document.getElementById('wiz-schedule-dt')?.value || _queueWizardState.scheduleDt || '').trim();
        if (!dtVal) throw new Error('Selecione a data/hora da programação.');
        return {
            launchChoice: {
                mode: 'scheduled',
                scheduleLocalDt: dtVal,
                metaStartTimeIso: formatMetaStartTimeIso(dtVal),
                schedulePtBr: formatPtBrDateTime(dtVal),
                autoActive: true
            },
            initialStatus: 'ACTIVE'
        };
    }
    return {
        launchChoice: { mode: 'instant', scheduleLocalDt: '', metaStartTimeIso: '', schedulePtBr: '', autoActive: false },
        initialStatus: _queueWizardState.scheduleMode === 'paused' ? 'PAUSED' : 'ACTIVE'
    };
}

async function approveQueueReviewItem(advanceNext = true) {
    const task = (dupQueueState.tasks || []).find(t => t.id === _queueWizardState.taskId);
    if (!task) return;
    if (!_queueWizardState.accountId || !_queueWizardState.campaignId) {
        _queueWizardState.loadError = 'Selecione Conta e Campanha antes de enviar para a fila.';
        renderQueueReviewWizard();
        return;
    }
    const campObj = _queueWizardState.campaigns.find(c => c.id === _queueWizardState.campaignId) || null;
    const accObj = (metaState.accounts || []).find(a => a.id === _queueWizardState.accountId) || null;

    let approvedConfig = null;
    if (_queueWizardState.taskKind === 'reactivate') {
        approvedConfig = {
            taskKind: 'reactivate',
            accountId: _queueWizardState.accountId,
            accountName: accObj?.name || _queueWizardState.accountId,
            campaignId: _queueWizardState.campaignId,
            campaignName: campObj?.name || _queueWizardState.campaignId,
            reactivateCount: _queueWizardState.reactivateCount || 10,
            approvedAt: new Date().toLocaleTimeString('pt-BR', { hour12: false })
        };
    } else {
        const checkedCountries = _queueWizardState.selectedCountries.filter(c => c._checked);
        if (!_queueWizardState.adsetId) {
            _queueWizardState.loadError = 'Selecione um Conjunto Base para duplicar.';
            renderQueueReviewWizard();
            return;
        }
        if (checkedCountries.length === 0) {
            _queueWizardState.loadError = 'Marque pelo menos 1 país para duplicar.';
            renderQueueReviewWizard();
            return;
        }
        let launchData;
        try {
            launchData = buildWizardLaunchChoice();
        } catch (e) {
            _queueWizardState.loadError = e.message;
            renderQueueReviewWizard();
            return;
        }
        const adsetObj = _queueWizardState.adsets.find(a => a.id === _queueWizardState.adsetId) || null;
        if (_queueWizardState.packObj && typeof linkCampaignToPack === 'function') {
            linkCampaignToPack(_queueWizardState.campaignId, _queueWizardState.packObj, {
                accountId: _queueWizardState.accountId,
                campaignName: campObj?.name || ''
            }).catch(() => {});
        }
        approvedConfig = {
            taskKind: 'duplicate',
            accountId: _queueWizardState.accountId,
            accountName: accObj?.name || _queueWizardState.accountId,
            campaignId: _queueWizardState.campaignId,
            campaignName: campObj?.name || _queueWizardState.campaignId,
            adsetId: _queueWizardState.adsetId,
            adsetName: adsetObj?.name || _queueWizardState.adsetId,
            nicheSlug: task.niche || (campObj ? extractNicheFromCampaign(campObj.name || '') : ''),
            linkedPackId: _queueWizardState.packObj?.pack_id || _queueWizardState.packObj?.name || '',
            linkedPackName: _queueWizardState.packObj?.name || '',
            countriesToDuplicate: checkedCountries.map(c => ({
                code: c.code,
                adSetName: c.adSetName,
                langCode: c.langCode,
                langName: c.langName,
                priority: Boolean(c.priority),
                _blockId: c._blockId,
                _blockTitle: c._blockTitle,
                _blockLangCode: c._blockLangCode
            })),
            launchChoice: launchData.launchChoice,
            initialStatus: launchData.initialStatus,
            nameFormat: _queueWizardState.nameFormat || 'country_only',
            selectedPageOverride: _queueWizardState.selectedPageOverride || 'auto',
            approvedAt: new Date().toLocaleTimeString('pt-BR', { hour12: false })
        };
    }

    task.done = false;
    task.queueStatus = 'queued';
    task.approvedConfig = approvedConfig;
    task.errorInfo = null;
    task.waitingNote = '';
    saveDupQueueState();
    renderDupQueueList();

    startQueueWorker(false);

    if (advanceNext) {
        const nextTask = getNextPendingReviewTask(task.id);
        if (nextTask) {
            await openQueueReviewWizard(nextTask.id);
        } else {
            closeQueueReviewWizard();
            setDupQueueStatusMsg('✅ Todos os itens revisados foram enfileirados! Acompanhe na barra da fila acima.', 'success');
        }
    } else {
        closeQueueReviewWizard();
    }
}

function skipQueueReviewItem() {
    const nextTask = getNextPendingReviewTask(_queueWizardState.taskId);
    if (!nextTask || nextTask.id === _queueWizardState.taskId) {
        closeQueueReviewWizard();
        return;
    }
    openQueueReviewWizard(nextTask.id);
}

function ignoreQueueTaskFromWizard() {
    const task = (dupQueueState.tasks || []).find(t => t.id === _queueWizardState.taskId);
    if (!task) return;
    task.done = false;
    task.queueStatus = 'ignored';
    saveDupQueueState();
    renderDupQueueList();
    const nextTask = getNextPendingReviewTask();
    if (nextTask) openQueueReviewWizard(nextTask.id);
    else closeQueueReviewWizard();
}

function removeTaskFromExecutionQueue(taskId) {
    const task = (dupQueueState.tasks || []).find(t => t.id === taskId);
    if (!task || getTaskQueueStatus(task) === 'running') return;
    task.queueStatus = 'pending_review';
    saveDupQueueState();
    renderDupQueueList();
}

function renderDupQueueWorkerBar() {
    const bar = document.getElementById('dup-queue-worker-bar');
    if (!bar) return;
    const allTasks = dupQueueState.tasks || [];
    if (allTasks.length === 0) {
        bar.classList.add('twod-hidden');
        return;
    }
    bar.classList.remove('twod-hidden');

    const queuedN = allTasks.filter(t => ['queued', 'running', 'waiting_quota'].includes(getTaskQueueStatus(t))).length;
    const reviewN = allTasks.filter(t => getTaskQueueStatus(t) === 'pending_review').length;
    const badgeEl = document.getElementById('dup-queue-worker-badge');
    const msgEl = document.getElementById('dup-queue-worker-msg');
    const startBtn = document.getElementById('btn-dup-queue-start-worker');
    const pauseBtn = document.getElementById('btn-dup-queue-pause-worker');
    const skipBtn = document.getElementById('btn-dup-queue-skip-rest');
    const wizBtn = document.getElementById('btn-dup-queue-wizard');

    if (wizBtn) {
        wizBtn.textContent = reviewN > 0 ? `🧭 Revisar & Enfileirar (${reviewN})` : '🧭 Revisar Fila';
    }

    bar.classList.remove('is-running', 'is-resting');
    if (_queueWorker.resting) {
        bar.classList.add('is-resting');
        const secs = Math.max(0, Math.ceil((_queueWorker.restEndsAtMs - Date.now()) / 1000));
        if (badgeEl) {
            badgeEl.className = 'studio-mini-badge warn';
            badgeEl.textContent = `😴 Descansando (${secs}s)`;
        }
        if (msgEl) msgEl.textContent = _queueWorker.restReason || `Aguardando alívio da cota Meta API (${secs}s restantes)...`;
        if (startBtn) startBtn.classList.add('twod-hidden');
        if (pauseBtn) pauseBtn.classList.remove('twod-hidden');
        if (skipBtn) skipBtn.classList.toggle('twod-hidden', !_queueWorker.restBypassAllowed);
        return;
    }

    if (_queueWorker.running) {
        bar.classList.add('is-running');
        const cur = allTasks.find(t => t.id === _queueWorker.currentTaskId);
        if (badgeEl) {
            badgeEl.className = 'studio-mini-badge ok';
            badgeEl.textContent = '⚙️ Fila Rodando';
        }
        if (msgEl) {
            msgEl.textContent = cur
                ? `Executando [${cur.site}] Post ${cur.postId} (${cur.rawAction}) • ${queuedN} restante(s) na fila.`
                : `Processando fila (${queuedN} na fila)...`;
        }
        if (startBtn) startBtn.classList.add('twod-hidden');
        if (pauseBtn) pauseBtn.classList.remove('twod-hidden');
        if (skipBtn) skipBtn.classList.add('twod-hidden');
        return;
    }

    if (badgeEl) {
        badgeEl.className = 'studio-mini-badge info';
        badgeEl.textContent = queuedN > 0 ? (_queueWorker.paused ? '⏸️ Pausada' : `🚀 ${queuedN} Pronta(s)`) : '📋 Modo Fila';
    }
    if (msgEl) {
        msgEl.textContent = queuedN > 0
            ? `${queuedN} tarefa(s) aprovada(s) pronta(s) para rodar em sequência${reviewN > 0 ? ` • ${reviewN} aguardando revisão` : ''}.`
            : `Cole suas campanhas ou clique em "Revisar & Enfileirar" para ir dando OK item por item.`;
    }
    if (startBtn) {
        startBtn.classList.toggle('twod-hidden', queuedN === 0);
        startBtn.textContent = _queueWorker.paused ? `▶️ Retomar Fila (${queuedN})` : `▶️ Iniciar Fila (${queuedN})`;
    }
    if (pauseBtn) pauseBtn.classList.add('twod-hidden');
    if (skipBtn) skipBtn.classList.add('twod-hidden');
}

function pauseQueueWorker() {
    _queueWorker.paused = true;
    _queueWorker.running = false;
    _queueWorker.resting = false;
    _queueWorker.skipRestRequested = false;
    if (typeof metaState === 'object' && metaState.isDuplicating) {
        metaState.stopDuplicationRequested = true;
    }
    if (_queueWorker.restTimerId) {
        clearInterval(_queueWorker.restTimerId);
        _queueWorker.restTimerId = null;
    }
    renderDupQueueWorkerBar();
}

function skipQueueRestCooldown() {
    if (!_queueWorker.restBypassAllowed) return;
    _queueWorker.skipRestRequested = true;
}

async function waitQueueRestSeconds(seconds, reasonText, bypassAllowed = true) {
    const secs = Math.max(1, Math.round(Number(seconds || 1)));
    _queueWorker.resting = true;
    _queueWorker.restRemainingMs = secs * 1000;
    _queueWorker.restEndsAtMs = Date.now() + _queueWorker.restRemainingMs;
    _queueWorker.restReason = reasonText;
    _queueWorker.restBypassAllowed = bypassAllowed;
    _queueWorker.skipRestRequested = false;
    renderDupQueueWorkerBar();

    while (_queueWorker.restRemainingMs > 0) {
        if (_queueWorker.paused) break;
        if (bypassAllowed && _queueWorker.skipRestRequested) break;
        const stepWait = Math.max(10, Number(_queueWorkerConfig.tickMs) || 1000);
        await new Promise(r => setTimeout(r, stepWait));
        _queueWorker.restRemainingMs = Math.max(0, _queueWorker.restRemainingMs - 1000);
        _queueWorker.restEndsAtMs = Date.now() + _queueWorker.restRemainingMs;
        renderDupQueueWorkerBar();
    }

    _queueWorker.resting = false;
    _queueWorker.restRemainingMs = 0;
    _queueWorker.restEndsAtMs = 0;
    _queueWorker.restReason = '';
    _queueWorker.skipRestRequested = false;
    renderDupQueueWorkerBar();
}

async function ensureSafeQuotaBeforeQueueTask(isFirstInLoop) {
    const fetchQuota = async (probe) => {
        if (typeof refreshMetaQuotaBadge === 'function') {
            const snap = await refreshMetaQuotaBadge(probe, { force: true });
            if (snap) return snap;
        }
        return (typeof getMetaQuotaLiveSnapshot === 'function' ? getMetaQuotaLiveSnapshot() : null);
    };

    let snap = await fetchQuota(false);
    while (!_queueWorker.paused && snap) {
        const guard = snap.guard || {};
        const maxPct = Number(snap.max_pct ?? snap.usage?.max_pct ?? 0);
        const circuitOpen = Boolean(guard.circuit_open) && Number(guard.circuit_seconds_left || 0) > 0;

        if (circuitOpen || maxPct >= 85) {
            const waitSecs = circuitOpen
                ? Math.max(Number(guard.circuit_seconds_left || 60) + 5, 65)
                : Number(_queueWorkerConfig.highQuotaRestSecs || 90);
            const reason = circuitOpen
                ? `Trava anti-rajada ativa (${maxPct}% de uso). Descansando API antes da próxima tarefa...`
                : `Cota Meta em ${maxPct}% (>= 85%). Descansando API para evitar bloqueio...`;
            if (typeof logMetaTerminal === 'function') logMetaTerminal(`😴 [Modo Fila] ${reason} (${waitSecs}s)`, 'warn');
            await waitQueueRestSeconds(waitSecs, reason, !circuitOpen);
            if (_queueWorker.paused) return false;
            snap = await fetchQuota(true);
            continue;
        }

        if (maxPct >= 65) {
            const prevSecs = Number(_queueWorkerConfig.preventiveRestSecs || 20);
            await waitQueueRestSeconds(prevSecs, `Cota Meta em ${maxPct}% — pausa preventiva de ${prevSecs}s entre tarefas...`, true);
            break;
        }

        if (!isFirstInLoop) {
            const interSecs = Number(_queueWorkerConfig.interTaskRestSecs || 4);
            await waitQueueRestSeconds(interSecs, `Descanso rápido entre tarefas (cota ${maxPct}%)...`, true);
        }
        break;
    }
    return !_queueWorker.paused;
}

async function executeQueueReactivateTask(task) {
    const cfg = task.approvedConfig || {};
    const adsets = await fetchCampaignAdSetsIsolated(cfg.campaignId, true);
    const paused = adsets.filter(a => a.status === 'PAUSED');
    if (paused.length === 0) {
        return { ok: true, completedNote: 'Todos os conjuntos já estavam ativos (0 PAUSED).' };
    }
    const targetN = cfg.reactivateCount === 'all' ? paused.length : Math.min(paused.length, Number(cfg.reactivateCount) || 10);
    const targets = paused.slice(0, targetN);
    let ok = 0;
    let firstErr = null;
    for (const adset of targets) {
        if (_queueWorker.paused) {
            return { ok: false, stoppedByUser: true };
        }
        const res = await metaGraphPost(`/${META_GRAPH_VERSION}/${adset.id}`, { status: 'ACTIVE' });
        if (res && !res.error) {
            ok++;
            adset.status = 'ACTIVE';
            await new Promise(r => setTimeout(r, 450));
        } else {
            firstErr = res?.error || res || { message: 'Falha ao ativar conjunto PAUSED.' };
            break;
        }
    }
    if (firstErr) {
        const isRl = typeof isMetaRateLimitError === 'function' ? isMetaRateLimitError(firstErr) : false;
        const isCb = Boolean(firstErr?.is_circuit_breaker);
        return {
            ok: false,
            abortedReason: typeof formatMetaApiError === 'function' ? formatMetaApiError(firstErr) : (firstErr.message || String(firstErr)),
            isRateLimit: isRl || isCb,
            isCircuitBreaker: isCb,
            retryAfterSeconds: Number(firstErr?.retry_after_seconds || 0),
            accountId: cfg.accountId,
            campaignId: cfg.campaignId,
            adsetId: targets[ok]?.id || ''
        };
    }
    return { ok: true, completedNote: `${ok} conjunto(s) reativado(s) em ACTIVE.` };
}

async function executeQueueDuplicateTask(task) {
    const cfg = task.approvedConfig || {};
    const freshAdSets = await fetchCampaignAdSetsIsolated(cfg.campaignId, true);
    const campObj = { id: cfg.campaignId, name: cfg.campaignName };
    const adsetObj = freshAdSets.find(a => a.id === cfg.adsetId) || { id: cfg.adsetId, name: cfg.adsetName };
    const remaining = (cfg.countriesToDuplicate || []).filter(c => !findExistingAdSetForCountry(c, freshAdSets));

    if (remaining.length === 0) {
        return { ok: true, successCount: 0, failCount: 0, remainingCountries: [], completedNote: 'Todos os países já existem na campanha.' };
    }

    task.approvedConfig.countriesToDuplicate = remaining;
    saveDupQueueState();

    const packInfo = await resolveAutoOneDrivePackForTask(task, campObj);
    let linkedPackObj = packInfo.pack || null;
    if (cfg.linkedPackName && packInfo.candidates?.length) {
        const exact = packInfo.candidates.find(p => p.name === cfg.linkedPackName || p.pack_id === cfg.linkedPackId);
        if (exact) linkedPackObj = exact;
    }

    let effectiveLaunch = cfg.launchChoice || { mode: 'instant' };
    let effectiveInitialStatus = cfg.initialStatus || 'ACTIVE';
    if (effectiveLaunch.mode === 'scheduled' && effectiveLaunch.scheduleLocalDt) {
        const dtMs = new Date(effectiveLaunch.scheduleLocalDt).getTime();
        if (!isNaN(dtMs) && dtMs <= Date.now() + 5 * 60 * 1000) {
            if (typeof logMetaTerminal === 'function') {
                logMetaTerminal(`⏰ [Modo Fila] Horário programado (${effectiveLaunch.schedulePtBr}) já atingido — publicando diretamente em ACTIVE.`, 'info');
            }
            effectiveLaunch = { mode: 'instant', scheduleLocalDt: '', metaStartTimeIso: '', schedulePtBr: '', autoActive: false };
            effectiveInitialStatus = 'ACTIVE';
        }
    }

    const res = await startBatchDuplication({
        taskId: task.id,
        accountId: cfg.accountId,
        campaignId: cfg.campaignId,
        adsetId: cfg.adsetId,
        campObj,
        adsetObj,
        adsets: freshAdSets,
        countriesToDuplicate: remaining,
        launchChoice: effectiveLaunch,
        initialStatus: effectiveInitialStatus,
        nameFormat: cfg.nameFormat || 'country_only',
        selectedPageOverride: cfg.selectedPageOverride || 'auto',
        linkedPackObj,
        suppressAlert: true,
        onCountrySuccess: (country) => {
            if (!task.approvedConfig?.countriesToDuplicate) return;
            task.approvedConfig.countriesToDuplicate = task.approvedConfig.countriesToDuplicate.filter(
                x => !(x._blockId === country._blockId && x.adSetName === country.adSetName)
            );
            saveDupQueueState();
        }
    });
    return res || { ok: false, abortedReason: 'Falha desconhecida ao executar duplicação.', remainingCountries: remaining };
}

function recordQueueTaskError(task, errPayload) {
    const cfg = task.approvedConfig || {};
    const accountId = errPayload.accountId || cfg.accountId || '';
    const campaignId = errPayload.campaignId || cfg.campaignId || '';
    const adsetId = errPayload.adsetId || cfg.adsetId || '';
    const adId = errPayload.adId || '';
    const targetAdsetId = errPayload.targetAdsetId || '';
    const pageId = errPayload.pageId || '';
    const urls = typeof buildMetaAdsManagerUrls === 'function'
        ? buildMetaAdsManagerUrls({ accountId, campaignId, adsetId, adId, targetAdsetId, pageId })
        : {};

    task.done = false;
    task.queueStatus = 'error';
    task.waitingNote = '';
    if (Array.isArray(errPayload.remainingCountries) && task.approvedConfig) {
        task.approvedConfig.countriesToDuplicate = errPayload.remainingCountries;
    }
    task.errorInfo = {
        message: errPayload.abortedReason || 'Erro na execução da campanha.',
        time: new Date().toLocaleTimeString('pt-BR', { hour12: false }),
        accountId,
        campaignId,
        adsetId,
        adId,
        targetAdsetId,
        pageId,
        isPagePerm: Boolean(errPayload.isPagePerm),
        remainingCount: Array.isArray(errPayload.remainingCountries) ? errPayload.remainingCountries.length : 0,
        urls
    };
    saveDupQueueState();
}

function pickNextQueuedTask() {
    const tasks = dupQueueState.tasks || [];
    return tasks.find(t => getTaskQueueStatus(t) === 'waiting_quota')
        || tasks.find(t => getTaskQueueStatus(t) === 'queued')
        || null;
}

function startQueueWorker(userClicked = false) {
    if (_queueWorker.loopActive) {
        if (userClicked) {
            _queueWorker.paused = false;
            _queueWorker.skipRestRequested = true;
            renderDupQueueWorkerBar();
        }
        return;
    }
    if (!userClicked && _queueWorker.paused) return;
    _queueWorker.paused = false;
    runQueueWorkerLoop();
}

async function runQueueWorkerLoop() {
    if (_queueWorker.loopActive) return;
    _queueWorker.loopActive = true;
    _queueWorker.running = true;
    _queueWorker.completedInRun = 0;

    try {
        while (!_queueWorker.paused) {
            const task = pickNextQueuedTask();
            if (!task) break;

            // Aguarda se usuário estiver rodando uma duplicação manual no momento
            while (metaState.isDuplicating && !_queueWorker.paused) {
                await new Promise(r => setTimeout(r, 1500));
            }
            if (_queueWorker.paused) break;

            const safe = await ensureSafeQuotaBeforeQueueTask(_queueWorker.completedInRun === 0);
            if (!safe) break;

            _queueWorker.currentTaskId = task.id;
            task.queueStatus = 'running';
            task.waitingNote = '';
            saveDupQueueState();
            renderDupQueueList();

            let res;
            try {
                if (task.approvedConfig?.taskKind === 'reactivate') {
                    res = await executeQueueReactivateTask(task);
                } else {
                    res = await executeQueueDuplicateTask(task);
                }
            } catch (e) {
                const msg = e.message || String(e);
                const isRl = typeof isMetaRateLimitError === 'function' ? isMetaRateLimitError(msg) : false;
                res = { ok: false, abortedReason: msg, isRateLimit: isRl };
            }

            if (res?.stoppedByUser || _queueWorker.paused) {
                task.queueStatus = 'queued';
                if (Array.isArray(res?.remainingCountries) && task.approvedConfig) {
                    task.approvedConfig.countriesToDuplicate = res.remainingCountries;
                }
                _queueWorker.paused = true;
                saveDupQueueState();
                renderDupQueueList();
                break;
            }

            if (res?.ok) {
                task.done = true;
                task.queueStatus = 'done';
                task.errorInfo = null;
                task.completedNote = res.completedNote || `${res.successCount || 0} conjunto(s) criado(s).`;
                _queueWorker.completedInRun++;
                saveDupQueueState();
                populateDupQueueSiteFilter();
                renderDupQueueList();
                continue;
            }

            if (res?.isRateLimit || res?.isCircuitBreaker) {
                task.queueStatus = 'waiting_quota';
                task.waitingNote = res.abortedReason || 'Aguardando alívio da cota Meta API.';
                if (Array.isArray(res.remainingCountries) && task.approvedConfig) {
                    task.approvedConfig.countriesToDuplicate = res.remainingCountries;
                }
                saveDupQueueState();
                renderDupQueueList();
                const waitS = Math.max(Number(res.retryAfterSeconds || 0) + 10, Number(_queueWorkerConfig.rateLimitMinRestSecs || 120));
                await waitQueueRestSeconds(waitS, `Rate limit / Cota atingida em Post ${task.postId}. Descansando ${waitS}s para retomar automaticamente...`, !res.isCircuitBreaker);
                continue;
            }

            recordQueueTaskError(task, res || {});
            renderDupQueueList();
        }
    } finally {
        _queueWorker.running = false;
        _queueWorker.resting = false;
        _queueWorker.currentTaskId = '';
        _queueWorker.loopActive = false;
        renderDupQueueList();
    }
}

function renderDupQueueErrorsSection() {
    const sec = document.getElementById('dup-queue-errors-section');
    if (!sec) return;
    const errorTasks = (dupQueueState.tasks || []).filter(t => getTaskQueueStatus(t) === 'error');
    if (errorTasks.length === 0) {
        sec.classList.add('twod-hidden');
        sec.innerHTML = '';
        return;
    }

    sec.classList.remove('twod-hidden');
    const cardsHtml = errorTasks.map(task => {
        const err = task.errorInfo || {};
        const urls = err.urls || {};
        const linksHtml = [
            urls.campaignUrl ? `<a class="btn btn-outline btn-sm" href="${_dqEsc(urls.campaignUrl)}" target="_blank" rel="noopener">📢 Campanha</a>` : '',
            urls.adsetUrl ? `<a class="btn btn-outline btn-sm" href="${_dqEsc(urls.adsetUrl)}" target="_blank" rel="noopener">📦 Conjunto</a>` : '',
            urls.adUrl ? `<a class="btn btn-outline btn-sm" href="${_dqEsc(urls.adUrl)}" target="_blank" rel="noopener">🎨 Anúncio</a>` : '',
            (err.isPagePerm && urls.pageSettingsUrl) ? `<a class="btn btn-outline btn-sm" href="${_dqEsc(urls.pageSettingsUrl)}" target="_blank" rel="noopener">📄 Página BM</a>` : ''
        ].filter(Boolean).join('');

        const remText = err.remainingCount > 0 ? ` • Restam ${err.remainingCount} país(es)` : '';
        return `
            <div class="dup-queue-error-card" id="dup-queue-err-card-${_dqEsc(task.id)}">
                <div class="dup-queue-error-body">
                    <div style="display:flex; gap:6px; align-items:center; flex-wrap:wrap;">
                        <span class="dup-queue-site-pill">${_dqEsc(task.site)}</span>
                        <strong style="color:#f8fafc;">Post ${_dqEsc(task.postId)}</strong>
                        <span class="dup-queue-acc-num">${_dqEsc(task.approvedConfig?.accountName || `Conta ${task.accountNumPad}`)}</span>
                        <span class="text-muted" style="font-size:11px;">${_dqEsc(err.time || '')}${remText}</span>
                    </div>
                    <div class="dup-queue-error-msg">❌ ${_dqEsc(err.message || 'Falha não especificada.')}</div>
                    ${linksHtml ? `<div style="display:flex; gap:6px; flex-wrap:wrap; margin-top:8px;">${linksHtml}</div>` : ''}
                </div>
                <div class="dup-queue-error-actions">
                    <button type="button" class="btn btn-primary btn-sm" onclick="recheckQueueErrorTask('${_dqEsc(task.id)}')">🔄 Verificar Novamente</button>
                    <button type="button" class="btn btn-outline btn-sm" onclick="ignoreQueueErrorTask('${_dqEsc(task.id)}')">🚫 Ignorar</button>
                </div>
            </div>
        `;
    }).join('');

    sec.innerHTML = `
        <div class="dup-queue-errors-header">
            <div>
                <h3>⚠️ Erros para Conferir (${errorTasks.length})</h3>
                <div class="text-muted" style="font-size:11.5px; margin-top:2px;">Campanhas anotadas para sua revisão — a fila seguiu para as próximas sem perder o ritmo.</div>
            </div>
            <button type="button" class="btn btn-outline btn-sm" onclick="recheckAllQueueErrors()">🔄 Verificar Todos</button>
        </div>
        <div class="dup-queue-errors-list">${cardsHtml}</div>
    `;
}

function recheckQueueErrorTask(taskId) {
    const task = (dupQueueState.tasks || []).find(t => t.id === taskId);
    if (!task) return Promise.resolve();
    task.done = false;
    task.queueStatus = 'pending_review';
    saveDupQueueState();
    renderDupQueueList();
    return openQueueReviewWizard(task.id);
}

function recheckAllQueueErrors() {
    const errorTasks = (dupQueueState.tasks || []).filter(t => getTaskQueueStatus(t) === 'error');
    if (errorTasks.length === 0) return Promise.resolve();
    errorTasks.forEach(t => {
        t.done = false;
        t.queueStatus = 'pending_review';
    });
    saveDupQueueState();
    renderDupQueueList();
    return openQueueReviewWizard(errorTasks[0].id);
}

function ignoreQueueErrorTask(taskId) {
    const task = (dupQueueState.tasks || []).find(t => t.id === taskId);
    if (!task) return;
    task.done = false;
    task.queueStatus = 'ignored';
    saveDupQueueState();
    renderDupQueueList();
}

function initDupQueueModule() {
    loadDupQueueState();
    populateDupQueueSiteFilter();
    renderDupQueueList();
    const pasteEl = document.getElementById('dup-queue-paste-box');
    if (pasteEl && !pasteEl.dataset.pasteBound) {
        pasteEl.dataset.pasteBound = '1';
        pasteEl.addEventListener('paste', handleDupQueuePasteFromClipboard);
    }
    if (!window.__twodDupQueueMsgBound) {
        window.__twodDupQueueMsgBound = true;
        window.addEventListener('message', handleExternalDupQueueMessage);
    }
}

window.toggleDupQueueCard = toggleDupQueueCard;
window.handleDupQueueDocxUpload = handleDupQueueDocxUpload;
window.loadDupQueueFromPasteBox = loadDupQueueFromPasteBox;
window.toggleDupQueueHideDone = toggleDupQueueHideDone;
window.onDupQueueSiteFilterChanged = onDupQueueSiteFilterChanged;
window.onDupQueueStatusFilterChanged = onDupQueueStatusFilterChanged;
window.onDupQueueSearchInput = onDupQueueSearchInput;
window.toggleDupQueueTaskDone = toggleDupQueueTaskDone;
window.clearDupQueue = clearDupQueue;
window.prepareDupQueueTask = prepareDupQueueTask;
window.jumpQueueCountryReference = jumpQueueCountryReference;
window.reactivatePausedAdSetsFromQueue = reactivatePausedAdSetsFromQueue;
window.renderDupQueueList = renderDupQueueList;
window.parseDupQueueParagraphs = parseDupQueueParagraphs;
window.parseDupTaskActionSpec = parseDupTaskActionSpec;
window.extractParagraphsFromGoogleDocsHtml = extractParagraphsFromGoogleDocsHtml;
window.findMetaAccountForQueueTask = findMetaAccountForQueueTask;
window.rankAndSelectNCountries = rankAndSelectNCountries;
window.importDupQueueFromExternal = importDupQueueFromExternal;
window.serializeDupQueueTasksToCleanText = serializeDupQueueTasksToCleanText;
window.openQueueReviewWizard = openQueueReviewWizard;
window.closeQueueReviewWizard = closeQueueReviewWizard;
window.onWizardAccountChanged = onWizardAccountChanged;
window.onWizardCampaignChanged = onWizardCampaignChanged;
window.onWizardAdSetChanged = onWizardAdSetChanged;
window.onWizardBlockChanged = onWizardBlockChanged;
window.toggleWizardCountryAt = toggleWizardCountryAt;
window.onWizardReactivateCountInput = onWizardReactivateCountInput;
window.onWizardScheduleModeChanged = onWizardScheduleModeChanged;
window.applyWizardTimePreset = applyWizardTimePreset;
window.searchWizardOneDrivePacks = searchWizardOneDrivePacks;
window.listWizardAllOneDriveFolders = listWizardAllOneDriveFolders;
window.pickWizardOneDriveFolder = pickWizardOneDriveFolder;
window.pickWizardOneDriveFolderAt = pickWizardOneDriveFolderAt;
window.selectWizardCandidatePack = selectWizardCandidatePack;
window.selectWizardPreviewLang = selectWizardPreviewLang;
window.selectWizardPreviewLangAt = selectWizardPreviewLangAt;
window.openWizardFbThumbZoom = openWizardFbThumbZoom;
window.linkWizardSelectedPackNow = linkWizardSelectedPackNow;
window.approveQueueReviewItem = approveQueueReviewItem;
window.skipQueueReviewItem = skipQueueReviewItem;
window.ignoreQueueTaskFromWizard = ignoreQueueTaskFromWizard;
window.removeTaskFromExecutionQueue = removeTaskFromExecutionQueue;
window.startQueueWorker = startQueueWorker;
window.pauseQueueWorker = pauseQueueWorker;
window.skipQueueRestCooldown = skipQueueRestCooldown;
window.recheckQueueErrorTask = recheckQueueErrorTask;
window.recheckAllQueueErrors = recheckAllQueueErrors;
window.ignoreQueueErrorTask = ignoreQueueErrorTask;
window.getTaskQueueStatus = getTaskQueueStatus;
window._queueWorkerState = _queueWorker;
window._queueWorkerConfig = _queueWorkerConfig;

if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', initDupQueueModule);
} else {
    initDupQueueModule();
}
