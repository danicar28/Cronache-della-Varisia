import 'dotenv/config';
import express from 'express';
import path from 'node:path';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import { GoogleGenAI, ThinkingLevel, Type } from '@google/genai';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const PORT = Number(process.env.PORT) || 3000;

const PRIMARY_MODEL = 'gemini-4-hydrogen';
const FALLBACK_MODEL = 'gemini-3.1-flash-lite';

function createGeminiClient(apiVersion?: string) {
  const apiKey = process.env.GEMINI_API_KEY;
  if (!apiKey) {
    throw new Error('Chiave Gemini API non configurata sul server. Controlla il pannello Settings > Secrets.');
  }
  return new GoogleGenAI({
    apiKey,
    ...(apiVersion ? { apiVersion } : {}),
    httpOptions: {
      headers: {
        'User-Agent': 'aistudio-build',
      },
    },
  });
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function extractRawErrorDetails(err: unknown): { code?: number; status?: string; message: string } {
  const rawMessage = err instanceof Error ? err.message : String(err || '');
  const trimmed = rawMessage.trim();
  if (trimmed.startsWith('{')) {
    try {
      const parsed = JSON.parse(trimmed) as {
        error?: { code?: number; status?: string; message?: string };
      };
      if (parsed?.error) {
        return {
          code: parsed.error.code,
          status: parsed.error.status,
          message: parsed.error.message || trimmed,
        };
      }
    } catch {
      // ignore non-JSON
    }
  }
  const errObj = err as { status?: number; code?: number } | undefined;
  return {
    code: typeof errObj?.status === 'number' ? errObj.status : errObj?.code,
    message: rawMessage,
  };
}

function isTransientGeminiError(err: unknown): boolean {
  const details = extractRawErrorDetails(err);
  const msg = `${details.status || ''} ${details.message}`.toLowerCase();
  return (
    details.code === 503 ||
    details.code === 429 ||
    details.code === 500 ||
    details.code === 502 ||
    details.code === 504 ||
    msg.includes('503') ||
    msg.includes('unavailable') ||
    msg.includes('high demand') ||
    msg.includes('overloaded') ||
    msg.includes('resource_exhausted') ||
    msg.includes('429') ||
    msg.includes('temporarily') ||
    msg.includes('timeout') ||
    msg.includes('timed out') ||
    msg.includes('scaduto') ||
    msg.includes('etimedout') ||
    msg.includes('econnreset') ||
    msg.includes('fetch failed')
  );
}

function formatGeminiError(err: unknown): { httpStatus: number; message: string } {
  const details = extractRawErrorDetails(err);
  const msg = `${details.status || ''} ${details.message}`.toLowerCase();

  if (
    details.code === 503 ||
    msg.includes('503') ||
    msg.includes('unavailable') ||
    msg.includes('high demand') ||
    msg.includes('overloaded')
  ) {
    return {
      httpStatus: 503,
      message:
        'I server del Bardo AI (Gemini) stanno ricevendo troppe richieste in questo momento. Il diario è comunque salvato: riprova tra qualche istante.',
    };
  }
  if (details.code === 429 || msg.includes('429') || msg.includes('resource_exhausted')) {
    return {
      httpStatus: 429,
      message:
        'Limite temporaneo di richieste al minuto (rate limit) raggiunto. Attendi 15-30 secondi e riprova.',
    };
  }
  if (
    details.code === 401 ||
    details.code === 403 ||
    msg.includes('permission_denied') ||
    msg.includes('api_key_invalid') ||
    msg.includes('api key not valid')
  ) {
    return {
      httpStatus: details.code === 403 ? 403 : 400,
      message:
        'Chiave API Gemini non valida o non autorizzata. Verifica Settings > Secrets nel pannello AI Studio.',
    };
  }
  if (msg.includes('non configurata')) {
    return { httpStatus: 500, message: details.message };
  }
  return {
    httpStatus: 500,
    message: details.message || 'Errore imprevisto durante la chiamata al Bardo AI.',
  };
}

function withTimeout<T>(promise: Promise<T>, timeoutMs: number): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => {
      reject(new Error(`Timeout chiamata AI (${Math.round(timeoutMs / 1000)}s)`));
    }, timeoutMs);
    promise.then(
      (val) => {
        clearTimeout(timer);
        resolve(val);
      },
      (err) => {
        clearTimeout(timer);
        reject(err);
      }
    );
  });
}

async function withKeepAliveJson<T>(
  res: express.Response,
  work: () => Promise<T>
): Promise<void> {
  res.status(200);
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.setHeader('Cache-Control', 'no-cache, no-transform');
  res.setHeader('X-Accel-Buffering', 'no');
  res.flushHeaders?.();

  const heartbeat = setInterval(() => {
    if (!res.writableEnded) {
      res.write(' \n');
    }
  }, 4000);

  try {
    const payload = await work();
    clearInterval(heartbeat);
    if (!res.writableEnded) {
      res.end(JSON.stringify(payload));
    }
  } catch (err: unknown) {
    clearInterval(heartbeat);
    const formatted = formatGeminiError(err);
    if (!res.writableEnded) {
      res.end(JSON.stringify({ error: formatted.message, httpStatus: formatted.httpStatus }));
    }
  }
}

async function generateWithResilience(
  ai: GoogleGenAI,
  params: {
    contents: string;
    systemInstruction: string;
    thinkingLevel?: ThinkingLevel;
    responseMimeType?: string;
    responseSchema?: unknown;
    primaryTimeoutMs?: number;
  }
) {
  const attemptsPlan: Array<{
    model: string;
    retries: number;
    useThinking: boolean;
    timeoutMs: number;
  }> = [
    {
      model: PRIMARY_MODEL,
      retries: 1,
      useThinking: true,
      timeoutMs: params.primaryTimeoutMs ?? 20000,
    },
    {
      model: FALLBACK_MODEL,
      retries: 2,
      useThinking: false,
      timeoutMs: 32000,
    },
  ];

  let lastError: unknown;

  for (const plan of attemptsPlan) {
    for (let attempt = 0; attempt < plan.retries; attempt++) {
      try {
        const config: Record<string, unknown> = {
          systemInstruction: params.systemInstruction,
        };
        if (plan.useThinking && params.thinkingLevel) {
          config.thinkingConfig = { thinkingLevel: params.thinkingLevel };
        }
        if (params.responseMimeType) {
          config.responseMimeType = params.responseMimeType;
        }
        if (params.responseSchema) {
          config.responseSchema = params.responseSchema;
        }

        return await withTimeout(
          ai.models.generateContent({
            model: plan.model,
            contents: params.contents,
            config,
          }),
          plan.timeoutMs
        );
      } catch (err) {
        lastError = err;
        if (!isTransientGeminiError(err)) {
          throw err;
        }
        await sleep(450 * (attempt + 1));
      }
    }
  }

  throw lastError;
}

function splitTextIntoChunks(text: string, maxChunkSize = 50000): string[] {
  if (text.length <= maxChunkSize) return [text];
  const chunks: string[] = [];
  const paragraphs = text.split(/\n{2,}/);
  let current = '';

  for (const para of paragraphs) {
    if ((current + '\n\n' + para).length > maxChunkSize && current.length > 0) {
      chunks.push(current.trim());
      current = para;
    } else {
      current = current ? `${current}\n\n${para}` : para;
    }
  }
  if (current.trim()) {
    chunks.push(current.trim());
  }

  // Fallback if a single paragraph exceeds maxChunkSize
  const normalized: string[] = [];
  for (const chunk of chunks) {
    if (chunk.length <= maxChunkSize) {
      normalized.push(chunk);
    } else {
      for (let i = 0; i < chunk.length; i += maxChunkSize) {
        normalized.push(chunk.slice(i, i + maxChunkSize));
      }
    }
  }
  return normalized.slice(0, 16);
}

const extractionSchema = {
  type: Type.OBJECT,
  properties: {
    npcs: {
      type: Type.ARRAY,
      items: {
        type: Type.OBJECT,
        properties: {
          name: { type: Type.STRING, description: 'Nome del PNG o della fazione' },
          role: { type: Type.STRING, description: 'Ruolo, titolo, stirpe o affiliazione' },
          status: {
            type: Type.STRING,
            description: 'Uno tra: Alleato, Neutrale, Sospetto, Nemico, Sconosciuto',
          },
          desc: { type: Type.STRING, description: 'Sintesi chiara di chi è e cosa ha fatto' },
        },
        required: ['name', 'role', 'status', 'desc'],
      },
    },
    locations: {
      type: Type.ARRAY,
      items: {
        type: Type.OBJECT,
        properties: {
          name: { type: Type.STRING, description: 'Nome del luogo' },
          role: { type: Type.STRING, description: 'Regione, città o tipologia (es. Taverna, Dungeon)' },
          status: {
            type: Type.STRING,
            description: 'Uno tra: Esplorato, Sicuro, Pericoloso, Da esplorare',
          },
          desc: { type: Type.STRING, description: 'Descrizione e dettagli chiave emersi nel diario' },
        },
        required: ['name', 'role', 'status', 'desc'],
      },
    },
    quests: {
      type: Type.ARRAY,
      items: {
        type: Type.OBJECT,
        properties: {
          name: { type: Type.STRING, description: 'Titolo della missione o filone narrativo' },
          role: { type: Type.STRING, description: 'Mandante o ricompensa promessa' },
          status: {
            type: Type.STRING,
            description: 'Uno tra: Attiva, In corso, Completata, Fallita',
          },
          desc: { type: Type.STRING, description: 'Obiettivo e stato attuale' },
        },
        required: ['name', 'role', 'status', 'desc'],
      },
    },
    loot: {
      type: Type.ARRAY,
      items: {
        type: Type.OBJECT,
        properties: {
          name: { type: Type.STRING, description: 'Nome oggetto, artefatto o indizio' },
          role: { type: Type.STRING, description: 'Tipo, livello PF2E o possessore attuale' },
          status: {
            type: Type.STRING,
            description: 'Uno tra: In possesso, Identificato, Da identificare, Venduto/Usato',
          },
          desc: { type: Type.STRING, description: 'Effetti, provenienza o significato' },
        },
        required: ['name', 'role', 'status', 'desc'],
      },
    },
    timeline: {
      type: Type.ARRAY,
      items: {
        type: Type.OBJECT,
        properties: {
          name: { type: Type.STRING, description: 'Titolo sintetico dell’evento' },
          role: { type: Type.STRING, description: 'Numero sessione o data in gioco' },
          order: { type: Type.INTEGER, description: 'Indice progressivo cronologico (1, 2, 3...)' },
          desc: { type: Type.STRING, description: 'Cosa è accaduto' },
        },
        required: ['name', 'role', 'order', 'desc'],
      },
    },
    party: {
      type: Type.ARRAY,
      items: {
        type: Type.OBJECT,
        properties: {
          name: { type: Type.STRING, description: 'Voce di gruppo (es. Cassa comune, Debito, Favore)' },
          role: { type: Type.STRING, description: 'Categoria o valore stimato' },
          status: {
            type: Type.STRING,
            description: 'Uno tra: Attivo, Risolto, In sospeso',
          },
          desc: { type: Type.STRING, description: 'Dettagli su relazioni, debiti o accordi del gruppo' },
        },
        required: ['name', 'role', 'status', 'desc'],
      },
    },
  },
  required: ['npcs', 'locations', 'quests', 'loot', 'timeline', 'party'],
};

async function startServer() {
  const app = express();
  app.use(express.json({ limit: '5mb' }));
  const rejectedTtsStrategies = new Set<string>();

  app.get('/api/health', (_req, res) => {
    res.json({ ok: true });
  });

  app.post('/api/bardo/chat', async (req, res) => {
    const { question, diaryText, history, campaignName } = req.body as {
      question?: string;
      diaryText?: string;
      history?: Array<{ role: string; content: string }>;
      campaignName?: string;
    };

    if (!question || !question.trim()) {
      res.status(400).json({ error: 'Inserisci una domanda per il Bardo.' });
      return;
    }

    await withKeepAliveJson(res, async () => {
      const ai = createGeminiClient();
      const trimmedDiary = (diaryText || '').slice(0, 750000);
      const historyBlock =
        Array.isArray(history) && history.length > 0
          ? history
              .slice(-6)
              .map((m) => `${m.role === 'user' ? 'Giocatore' : 'Bardo'}: ${m.content}`)
              .join('\n')
          : '';

      const prompt = [
        `Campagna: ${campaignName || 'Pathfinder 2E'}`,
        '',
        'DIARIO DELLA CAMPAGNA:',
        trimmedDiary || '(Nessun diario caricato finora)',
        '',
        historyBlock ? `CONVERSAZIONE RECENTE:\n${historyBlock}\n` : '',
        `DOMANDA DEL GRUPPO:\n${question.trim()}`,
      ].join('\n');

      const response = await generateWithResilience(ai, {
        contents: prompt,
        systemInstruction:
          'Sei il Bardo archivista di un gruppo di Pathfinder 2E. Rispondi sempre in italiano chiaro, ben strutturato e fedele ai fatti scritti nel diario della campagna. Se un dettaglio non compare nel diario, dichiaralo onestamente invece di inventarlo. Usa formattazione Markdown pulita (**grassetto** per nomi di PNG, luoghi e oggetti chiave, *corsivo* per titoli o citazioni, __sottolineato__ per avvisi o dettagli critici, ed elenchi puntati leggibili).',
        thinkingLevel: ThinkingLevel.LOW,
        primaryTimeoutMs: 25000,
      });

      return { answer: response.text || 'Non ho trovato appunti pertinenti nelle pergamene.' };
    });
  });

  app.post('/api/bardo/speak', async (req, res) => {
    try {
      const { text, voiceName } = req.body as {
        text?: string;
        voiceName?: string;
      };

      if (!text || !text.trim()) {
        res.status(400).json({ error: 'Nessun testo da leggere.' });
        return;
      }

      const allowedVoices = new Set(['Charon', 'Fenrir', 'Puck']);
      const selectedVoice = voiceName && allowedVoices.has(voiceName) ? voiceName : 'Charon';

      const cleanText = text
        .replace(/<\/?u>/gi, '')
        .replace(/^#{1,6}\s+/gm, '')
        .replace(/^\s*[-*•]\s+/gm, '')
        .replace(/^\s*>\s+/gm, '')
        .replace(/\*\*\*([^*]+)\*\*\*/g, '$1')
        .replace(/\*\*([^*]+)\*\*/g, '$1')
        .replace(/__([^_]+)__/g, '$1')
        .replace(/\*([^*\n]+)\*/g, '$1')
        .replace(/`([^`\n]+)`/g, '$1')
        .replace(/\n{2,}/g, '. ')
        .replace(/\n/g, ', ')
        .replace(/\s{2,}/g, ' ')
        .trim()
        .slice(0, 2200);

      if (!cleanText) {
        res.status(400).json({ error: 'Testo non leggibile.' });
        return;
      }

      const ttsStrategies: Array<{
        apiVersion: string;
        model: string;
        useSpeechMetadata: boolean;
      }> = [
        { apiVersion: 'v1beta', model: 'gemini-3.8-flash-lite-tts', useSpeechMetadata: true },
        { apiVersion: 'v1alpha', model: 'gemini-3.8-flash-lite-tts', useSpeechMetadata: true },
        { apiVersion: 'v1beta', model: 'gemini-3.8-flash-lite-tts', useSpeechMetadata: false },
        { apiVersion: 'v1beta', model: 'gemini-3.8-flash-tts', useSpeechMetadata: false },
      ];

      const isSchemaOrFieldError = (err: unknown): boolean => {
        const details = extractRawErrorDetails(err);
        const msg = details.message.toLowerCase();
        return (
          details.code === 400 ||
          msg.includes('invalid_argument') ||
          msg.includes('unknown name') ||
          msg.includes('cannot find field') ||
          msg.includes('not found') ||
          details.code === 404
        );
      };

      const isRateLimitError = (err: unknown): boolean => {
        const details = extractRawErrorDetails(err);
        const msg = details.message.toLowerCase();
        return details.code === 429 || msg.includes('429') || msg.includes('resource_exhausted');
      };

      let chunkResponse;
      let lastErr: unknown;
      const rateLimitedModels = new Set<string>();

      for (const strategy of ttsStrategies) {
        const strategyKey = `${strategy.apiVersion}:${strategy.model}:${strategy.useSpeechMetadata}`;
        if (rejectedTtsStrategies.has(strategyKey) || rateLimitedModels.has(strategy.model)) {
          continue;
        }
        const ttsAi = createGeminiClient(strategy.apiVersion);

        try {
          const partPayload = strategy.useSpeechMetadata
            ? {
                text: cleanText,
                speechMetadata: {
                  style:
                    'Warm, expressive Italian male fantasy bard narrator, clear Italian pronunciation, calm epic storytelling cadence',
                },
              }
            : { text: cleanText };

          chunkResponse = await withTimeout(
            ttsAi.models.generateContent({
              model: strategy.model,
              contents: [
                {
                  role: 'user',
                  parts: [partPayload],
                },
              ],
              config: {
                responseModalities: ['AUDIO'],
                speechConfig: {
                  voiceConfig: {
                    prebuiltVoiceConfig: { voiceName: selectedVoice },
                  },
                },
              },
            }),
            25000
          );
          break;
        } catch (err) {
          lastErr = err;
          if (isSchemaOrFieldError(err)) {
            rejectedTtsStrategies.add(strategyKey);
            continue;
          }
          if (isRateLimitError(err)) {
            rateLimitedModels.add(strategy.model);
            continue;
          }
          if (isTransientGeminiError(err)) {
            await sleep(900);
            continue;
          }
          throw err;
        }
      }

      // If all models hit 429 burst limit, wait briefly and make one clean retry on flash-tts
      if (!chunkResponse && lastErr && isRateLimitError(lastErr)) {
        await sleep(3500);
        try {
          const retryAi = createGeminiClient('v1beta');
          chunkResponse = await withTimeout(
            retryAi.models.generateContent({
              model: 'gemini-3.8-flash-tts',
              contents: [{ role: 'user', parts: [{ text: cleanText }] }],
              config: {
                responseModalities: ['AUDIO'],
                speechConfig: {
                  voiceConfig: {
                    prebuiltVoiceConfig: { voiceName: selectedVoice },
                  },
                },
              },
            }),
            25000
          );
        } catch (retryErr) {
          lastErr = retryErr;
        }
      }

      if (!chunkResponse) {
        throw lastErr || new Error('Impossibile generare l’audio.');
      }

      const parts = chunkResponse.candidates?.[0]?.content?.parts || [];
      const audioPart = parts.find((p) => Boolean(p.inlineData?.data));
      const base64Audio = audioPart?.inlineData?.data;
      if (!base64Audio) {
        throw new Error('Nessun flusso audio generato dal modello TTS.');
      }

      const wavBuffer = Buffer.from(base64Audio, 'base64');
      res.status(200);
      res.setHeader('Content-Type', 'audio/wav');
      res.setHeader('Content-Length', String(wavBuffer.length));
      res.setHeader('Cache-Control', 'no-store');
      res.end(wavBuffer);
    } catch (err: unknown) {
      const formatted = formatGeminiError(err);
      res.status(formatted.httpStatus).json({ error: formatted.message });
    }
  });

  app.post('/api/bardo/extract', async (req, res) => {
    const { diaryText, chunkText, chunkIndex, totalChunks, existingNames } = req.body as {
      diaryText?: string;
      chunkText?: string;
      chunkIndex?: number;
      totalChunks?: number;
      existingNames?: string[];
    };

    const sourceText = chunkText ?? diaryText;
    if (!sourceText || !sourceText.trim()) {
      res.status(400).json({ error: 'Il diario è vuoto. Collega un file da Drive o incolla gli appunti.' });
      return;
    }

    await withKeepAliveJson(res, async () => {

      const ai = createGeminiClient();
      const isSingleChunk = typeof chunkText === 'string' && chunkText.trim().length > 0;
      const chunks = isSingleChunk
        ? [chunkText.slice(0, 60000)]
        : splitTextIntoChunks(sourceText.slice(0, 780000), 45000);
      const effectiveTotal = isSingleChunk && typeof totalChunks === 'number' && totalChunks > 0
        ? totalChunks
        : chunks.length;
      const startIndex = isSingleChunk && typeof chunkIndex === 'number' && chunkIndex >= 0
        ? chunkIndex
        : 0;

      const existingSet = new Set(
        Array.isArray(existingNames) ? existingNames.map((n) => n.trim().toLowerCase()) : []
      );

      const merged = {
        npcs: [] as Array<{ name: string; role: string; status: string; desc: string }>,
        locations: [] as Array<{ name: string; role: string; status: string; desc: string }>,
        quests: [] as Array<{ name: string; role: string; status: string; desc: string }>,
        loot: [] as Array<{ name: string; role: string; status: string; desc: string }>,
        timeline: [] as Array<{ name: string; role: string; order: number; desc: string }>,
        party: [] as Array<{ name: string; role: string; status: string; desc: string }>,
      };

      const seenPerCat: Record<string, Set<string>> = {
        npcs: new Set(existingSet),
        locations: new Set(existingSet),
        quests: new Set(existingSet),
        loot: new Set(existingSet),
        timeline: new Set(existingSet),
        party: new Set(existingSet),
      };

      let timelineOffset = 1;
      let completedChunks = 0;
      let partialWarning: string | null = null;

      for (let i = 0; i < chunks.length; i++) {
        if (i > 0) {
          await sleep(300);
        }

        const displayIndex = isSingleChunk ? startIndex + 1 : i + 1;
        const chunkPrompt = [
          `Analizza la sezione ${displayIndex} di ${effectiveTotal} del seguente diario di campagna Pathfinder 2E.`,
          existingNames && existingNames.length > 0
            ? `Elementi già presenti in archivio (NON ricrearli nemmeno con varianti di titolo, articoli o abbreviazioni): ${existingNames.slice(0, 350).join(', ')}`
            : '',
          'Estrai tutti i PNG/fazioni, luoghi, missioni, tesori/indizi rilevanti, eventi cronologici (timeline) ed eventuali note di gruppo (debiti, favori, cassa comune).',
          '',
          'TESTO:',
          chunks[i],
        ].join('\n');

        let response;
        try {
          response = await generateWithResilience(ai, {
            contents: chunkPrompt,
            systemInstruction:
              'Sei un archivista preciso di Pathfinder 2E. Estrai entità concrete e fedeli al testo in italiano, senza duplicare voci già esistenti.',
            thinkingLevel: ThinkingLevel.LOW,
            responseMimeType: 'application/json',
            responseSchema: extractionSchema,
            primaryTimeoutMs: 24000,
          });
        } catch (chunkErr) {
          if (completedChunks > 0 && isTransientGeminiError(chunkErr)) {
            partialWarning = `Elaborate ${completedChunks} sezioni su ${chunks.length}: i server AI sono temporaneamente occupati per le restanti parti.`;
            break;
          }
          throw chunkErr;
        }

        let parsed: Partial<typeof merged> = {};
        try {
          const cleaned = (response.text ?? '{}')
            .trim()
            .replace(/^```json\s*/i, '')
            .replace(/^```\s*/i, '')
            .replace(/```$/i, '')
            .trim();
          parsed = JSON.parse(cleaned) as Partial<typeof merged>;
        } catch {
          parsed = {};
        }

        for (const key of ['npcs', 'locations', 'quests', 'loot', 'party'] as const) {
          const list = Array.isArray(parsed[key]) ? parsed[key] : [];
          for (const item of list) {
            const norm = (item.name || '').trim().toLowerCase();
            if (norm && !seenPerCat[key].has(norm)) {
              seenPerCat[key].add(norm);
              merged[key].push({
                name: String(item.name || '').slice(0, 140),
                role: String(item.role || '').slice(0, 140),
                status: String(item.status || '').slice(0, 60),
                desc: String(item.desc || '').slice(0, 8000),
              });
            }
          }
        }

        const timelineList = Array.isArray(parsed.timeline) ? parsed.timeline : [];
        for (const ev of timelineList) {
          const norm = (ev.name || '').trim().toLowerCase();
          if (norm && !seenPerCat.timeline.has(norm)) {
            seenPerCat.timeline.add(norm);
            merged.timeline.push({
              name: String(ev.name || '').slice(0, 140),
              role: String(ev.role || '').slice(0, 140),
              order: timelineOffset++,
              desc: String(ev.desc || '').slice(0, 8000),
            });
          }
        }
        completedChunks++;
      }

      return {
        extracted: merged,
        chunksProcessed: completedChunks,
        totalChunks: chunks.length,
        partialWarning,
      };
    });
  });

  app.use('/api', (err: unknown, _req: express.Request, res: express.Response, next: express.NextFunction) => {
    if (res.headersSent) {
      next(err);
      return;
    }
    const status = (err as { status?: number })?.status || 400;
    const msg =
      status === 413
        ? 'Il testo inviato supera il limite massimo per una singola richiesta (5 MB).'
        : err instanceof Error
        ? err.message
        : 'Richiesta API non valida.';
    res.status(status).json({ error: msg });
  });

  if (process.env.NODE_ENV !== 'production') {
    app.get('/@vite/client', (_req, res) => {
      res.type('application/javascript').send(`
const sheetsMap = new Map();
export function updateStyle(id, content) {
  let style = sheetsMap.get(id);
  if (!style) {
    style = document.createElement('style');
    style.setAttribute('type', 'text/css');
    style.setAttribute('data-vite-dev-id', id);
    style.textContent = content;
    document.head.appendChild(style);
  } else if (style.textContent !== content) {
    style.textContent = content;
  }
  sheetsMap.set(id, style);
}
export function removeStyle(id) {
  const style = sheetsMap.get(id);
  if (style && style.parentNode) {
    style.parentNode.removeChild(style);
    sheetsMap.delete(id);
  }
}
export function createHotContext() {
  return {
    accept() {},
    acceptExports() {},
    dispose() {},
    prune() {},
    invalidate() {},
    decline() {},
    on() {},
    off() {},
    send() {},
    data: {},
  };
}
export function injectQuery(url, queryToInject) {
  if (url[0] !== '.' && url[0] !== '/') return url;
  const pathname = url.replace(/[?#].*$/, '');
  const { search, hash } = new URL(url, 'http://vite.dev');
  return \`\${pathname}?\${queryToInject}\${search ? '&' + search.slice(1) : ''}\${hash || ''}\`;
}
export class ErrorOverlay {}
`);
    });

    const { createServer: createViteServer } = await import('vite');
    const vite = await createViteServer({
      server: { middlewareMode: true, hmr: false, ws: false },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else {
    const distDir = path.resolve(__dirname, 'dist');
    app.use(express.static(distDir));
    app.get('*', (_req, res) => {
      const indexHtml = path.join(distDir, 'index.html');
      if (fs.existsSync(indexHtml)) {
        res.sendFile(indexHtml);
      } else {
        res.status(404).send('Build output non trovato.');
      }
    });
  }

  const server = app.listen(PORT, '0.0.0.0', () => {
    console.log(`Server attivo su http://0.0.0.0:${PORT}`);
  });
  server.requestTimeout = 300000;
}

startServer().catch((err) => {
  console.error('Errore avvio server:', err);
  process.exit(1);
});
