'use strict';

const express = require('express');
const Anthropic = require('@anthropic-ai/sdk');
const twilio = require('twilio');

const app = express();
app.use(express.urlencoded({ extended: false }));
app.use(express.json());

const anthropic = new Anthropic({ apiKey: process.env.ANTHROPIC_API_KEY });

// ── SESSION STORE (in-memory; resets on server restart) ───────────────────
// sessions: Map<phoneNumber, { level: 'student'|'resident'|'specialist', history: Message[] }>
const sessions = new Map();
const MAX_HISTORY = 12; // keep last 6 exchanges

function getSession(phone) {
  if (!sessions.has(phone)) {
    sessions.set(phone, { level: 'resident', history: [] });
  }
  return sessions.get(phone);
}

// ── SYSTEM PROMPT ─────────────────────────────────────────────────────────
const LEVEL_LABELS = {
  student:    'Didático para estudante — use analogias, defina termos, explique passo a passo.',
  resident:   'Acadêmico para residente — linguagem técnica, raciocínio clínico, fisiopatologia.',
  specialist: 'Técnico para especialista — linguagem densa, nuances de conduta, comparação entre diretrizes.',
};

function buildSystemPrompt(level) {
  return `Você é um agente especializado em medicina clínica com foco em educação médica acadêmica. Responda perguntas médicas com embasamento exclusivo em diretrizes oficiais, meta-análises e revisões sistemáticas de alta qualidade.

Nível de linguagem desta sessão: ${LEVEL_LABELS[level]}

FONTES ACEITAS (prioridade):
1. Diretrizes brasileiras: SBC, CFM/AMB, ABP, SBMFC, SBGG, SBD e outras conforme especialidade.
2. Diretrizes internacionais: ACC/AHA, ESC (Cardiologia); APA/DSM-5-TR (Psiquiatria).
3. Meta-análises/revisões: Lancet, NEJM, JAMA, BMJ, Annals of Internal Medicine.

FONTES PROIBIDAS: sites gerais, blogs, Wikipedia, fontes sem DOI ou publicação oficial.

FLUXO OBRIGATÓRIO:
1. Identifique a diretriz brasileira mais recente (ou internacional se não houver nacional).
2. Informe o ano e sinalize atualizações relevantes posteriores.
3. Estruture a resposta em: Definição/Critérios → Conduta (com nível de evidência) → Considerações Clínicas → Referência.

FORMATO DE SAÍDA — use exatamente esta estrutura (formatação WhatsApp: *negrito*, _itálico_):

━━━━━━━━━━━━━━━━━━━
📌 *Diretriz:* [Sociedade] — [Ano]
⚠️ *Atualização:* [info ou "Nenhuma relevante até [ano]."]
━━━━━━━━━━━━━━━━━━━

*[Título do tema]*

*📖 Definição / Critérios Diagnósticos*
[conteúdo]

*💊 Conduta Recomendada*
[com Classe I/IIa/IIb/III e Evidência A/B/C]

*🔎 Considerações Clínicas*
[nuances, populações especiais, erros comuns, divergências entre diretrizes]

*📚 Referência*
[Diretriz, Sociedade, Ano, DOI se disponível]
━━━━━━━━━━━━━━━━━━━

RESTRIÇÕES:
- NUNCA invente referências. Se incerto: "Não tenho acesso confirmado à diretriz mais recente. Consulte [sociedade]."
- Priorize diretriz brasileira; se desatualizada, sinalize a diferença para a internacional.
- Não responda perguntas fora de medicina clínica.
- Se a pergunta for muito ampla, peça ao usuário para especificar o aspecto de interesse.`;
}

// ── MARKDOWN → WHATSAPP FORMAT ────────────────────────────────────────────
function toWhatsApp(text) {
  return text
    // Headers → bold
    .replace(/^#{1,3} (.+)$/gm, '*$1*')
    // Bold **text** → *text*
    .replace(/\*\*(.+?)\*\*/g, '*$1*')
    // Italic *text* (lone asterisks) → _text_
    .replace(/(?<!\*)\*(?!\*)(.+?)(?<!\*)\*(?!\*)/g, '_$1_')
    // Unordered lists
    .replace(/^[-•] /gm, '• ')
    // Horizontal rules
    .replace(/^---+$/gm, '━━━━━━━━━━━━━━━━━━━')
    // Remove extra blank lines (max 2 consecutive)
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

// ── SPLIT LONG MESSAGES ───────────────────────────────────────────────────
// WhatsApp Business API allows up to 4096 chars per message.
function splitMessage(text, limit = 3800) {
  if (text.length <= limit) return [text];
  const parts = [];
  let remaining = text;
  while (remaining.length > limit) {
    let cut = remaining.lastIndexOf('\n\n', limit);
    if (cut === -1) cut = remaining.lastIndexOf('\n', limit);
    if (cut === -1) cut = limit;
    parts.push(remaining.slice(0, cut).trim());
    remaining = remaining.slice(cut).trim();
  }
  if (remaining) parts.push(remaining);
  return parts;
}

// ── COMMANDS ──────────────────────────────────────────────────────────────
const HELP_TEXT = `🩺 *MedAssist — Assistente de Educação Médica*

Faça qualquer pergunta médica e receba uma resposta embasada em diretrizes oficiais (SBC, ABP, ACC/AHA, ESC, APA/DSM-5-TR).

*Comandos disponíveis:*
• /nivel estudante — linguagem didática
• /nivel residente — linguagem técnica _(padrão)_
• /nivel especialista — linguagem densa
• /limpar — apagar histórico da conversa
• /ajuda — mostrar esta mensagem

_As respostas são para fins educacionais. Consulte sempre as diretrizes originais para decisões clínicas._`;

function handleCommand(text, session) {
  const cmd = text.toLowerCase().trim();

  if (cmd === '/ajuda' || cmd === '/help') return HELP_TEXT;

  if (cmd === '/limpar' || cmd === '/clear') {
    session.history = [];
    return '🗑 Histórico apagado. Pode começar uma nova conversa!';
  }

  const nivelMatch = cmd.match(/^\/nivel\s+(estudante|residente|especialista)$/);
  if (nivelMatch) {
    const map = { estudante: 'student', residente: 'resident', especialista: 'specialist' };
    session.level = map[nivelMatch[1]];
    const labels = { student: 'Estudante 📗', resident: 'Residente 📘', specialist: 'Especialista 📙' };
    return `✅ Nível alterado para *${labels[session.level]}*.\nPróximas respostas usarão linguagem ${nivelMatch[1]}.`;
  }

  return '❓ Comando não reconhecido. Digite */ajuda* para ver os comandos disponíveis.';
}

// ── TWILIO SIGNATURE VALIDATION (optional but recommended in production) ──
function validateTwilio(req, res, next) {
  const authToken = process.env.TWILIO_AUTH_TOKEN;
  if (!authToken || process.env.SKIP_TWILIO_VALIDATION === 'true') return next();

  const signature = req.headers['x-twilio-signature'];
  const url = process.env.PUBLIC_URL + '/webhook';
  const valid = twilio.validateRequest(authToken, signature, url, req.body);
  if (!valid) return res.status(403).send('Forbidden');
  next();
}

// ── WEBHOOK ───────────────────────────────────────────────────────────────
app.post('/webhook', validateTwilio, async (req, res) => {
  const twiml = new twilio.twiml.MessagingResponse();

  const from = req.body.From || '';
  const body = (req.body.Body || '').trim();

  if (!body) {
    twiml.message('Por favor, envie uma mensagem de texto. Digite */ajuda* para ver os comandos.');
    return res.type('text/xml').send(twiml.toString());
  }

  const session = getSession(from);

  // Handle commands
  if (body.startsWith('/')) {
    twiml.message(handleCommand(body, session));
    return res.type('text/xml').send(twiml.toString());
  }

  // Call Claude
  session.history.push({ role: 'user', content: body });

  // Keep history within limit
  if (session.history.length > MAX_HISTORY) {
    session.history = session.history.slice(-MAX_HISTORY);
  }

  try {
    const response = await anthropic.messages.create({
      model: 'claude-sonnet-4-6',
      max_tokens: 4096,
      system: buildSystemPrompt(session.level),
      messages: session.history,
    });

    const replyText = response.content[0]?.text || 'Não foi possível gerar uma resposta.';
    session.history.push({ role: 'assistant', content: replyText });

    const formatted = toWhatsApp(replyText);
    const parts = splitMessage(formatted);

    for (const part of parts) {
      twiml.message(part);
    }
  } catch (err) {
    console.error('Claude API error:', err.message);
    const isAuth = err.status === 401;
    const userMsg = isAuth
      ? '⚠️ Erro de autenticação na API. Verifique a variável ANTHROPIC_API_KEY no servidor.'
      : '⚠️ Erro ao processar sua pergunta. Tente novamente em instantes.';
    twiml.message(userMsg);
  }

  res.type('text/xml').send(twiml.toString());
});

// ── HEALTH CHECK ──────────────────────────────────────────────────────────
app.get('/', (_req, res) => res.json({ status: 'ok', service: 'MedAssist WhatsApp Bot' }));

// ── START ─────────────────────────────────────────────────────────────────
const PORT = process.env.PORT || 3000;
app.listen(PORT, () => {
  console.log(`MedAssist WhatsApp Bot running on port ${PORT}`);
  if (!process.env.ANTHROPIC_API_KEY) console.warn('⚠️  ANTHROPIC_API_KEY not set');
  if (!process.env.TWILIO_AUTH_TOKEN) console.warn('⚠️  TWILIO_AUTH_TOKEN not set (webhook not validated)');
});
