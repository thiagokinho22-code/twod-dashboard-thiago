# Sentinela 24h — Análise de Campanhas Caindo & Escaladas (Meta Ads + Gemini IA)

Este projeto base monitora **anúncios rejeitados (`DISAPPROVED` / `WITH_ISSUES`)**, prioriza **campanhas e conjuntos escalados** (orçamento acima do padrão `$1.00/dia` ou gasto diário alto), agrupa padrões de **reincidência** ("por que cai toda hora?") e usa **Google Gemini IA** para recomendar a melhor decisão prática (`TROCAR_CRIATIVO`, `REDUZIR_ORCAMENTO`, `REINICIAR_CAMPANHA`, `TROCAR_PAGINA`, `REVISAR_COPY_URL`, `MANTER`).

---

## Como deixar olhando 24h por dia (100% Grátis)

O backend da dashboard no **Render** (`render.yaml`) roda no plano **Free**, que hiberna após ~15 minutos sem tráfego se ninguém acessar. Para vigiar **24 horas por dia sem pagar nada**:

1. **Ative a chave do Cron 24h na Dashboard:**
   - Abra **🛡️ Sentinela & Quedas** na dashboard (usuário Admin) → **Configurar Monitor 24h & Alertas**.
   - Defina uma `Chave Secreta do Cron` (ou salve `SENTINEL_CRON_KEY` nas Environment Variables do Render).
   - Copie a **URL de Ping 24h** exibida lá:  
     `https://SEU-SERVICO.onrender.com/api/sentinel/cron?key=SUA_CHAVE`

2. **Crie um Ping gratuito a cada 10 ou 15 minutos (ex.: Cron-Job.org ou UptimeRobot):**
   - No [cron-job.org](https://cron-job.org) (gratuito), crie 1 Job `GET` para essa URL a cada **10 min** (ou **15 min**).
   - O ping acorda o Render, o Sentinela varre as contas com apenas 1 chamada leve filtrada por conta (`DISAPPROVED` / `WITH_ISSUES`) — pouquíssimo consumo de cota da Meta — e salva o histórico no **OneDrive (`.twod_hub/sentinel_state.json`)**.

3. **Receba alerta no celular na hora que cair (Telegram Grátis):**
   - Crie um bot no Telegram falando com `@BotFather` (`/newbot`) → pegue o **Bot Token**.
   - Descubra seu **Chat ID** falando com `@userinfobot`.
   - Salve no Render (`SENTINEL_TELEGRAM_BOT_TOKEN` e `SENTINEL_TELEGRAM_CHAT_ID`) ou na aba Sentinela.
   - Assim que uma campanha escalada cair de madrugada, o Gemini já analisa e o alerta chega direto no seu Telegram!

*(Alternativa opcional: rodar `python sentinela_24h.py --loop` em uma máquina ligada 24h ou contratar o Render Starter $7/mês).*
