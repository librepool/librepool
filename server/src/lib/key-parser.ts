/** One model id from a `*_MODELS` list (#382). A capability flag is set only
 *  when the paste declared it via a trailing `-TOOLS` / `-VISION` suffix;
 *  unset means "no opinion" so registration keeps its own defaults. */
export interface ParsedModelEntry {
  id: string;
  supportsTools?: boolean;
  supportsVision?: boolean;
  /** Explicit kind for a non-chat custom model carried by an export file
   *  (#564). Absent for chat models; when absent the importer falls back to
   *  its id-based classifier. */
  kind?: 'embedding' | 'image' | 'audio' | 'transcription';
}

export interface ParsedKey {
  rawKey: string;
  prefix: string;
  platform: string | null;
  /** Custom OpenAI-compatible endpoints are identified by their base_url, so a
   *  'custom' key is meaningless without one — the importer refuses those. Set
   *  by the formats that can carry it (export JSON, CSV, and the paired
   *  CUSTOM_<n>_BASE_URL / CUSTOM_<n>_KEY convention in .env). */
  baseUrl?: string;
  /** Custom endpoints only: models declared beside the key via
   *  CUSTOM_<n>_MODELS / <PREFIX>_CUSTOM_MODELS (#382). */
  models?: ParsedModelEntry[];
  /** Display name carried by a format that has one (CSV column 3, export
   *  JSON `label`). The import route stores it when present instead of
   *  falling back to the generated env-var-style name — without it a CSV
   *  round trip renamed every key. */
  label?: string;
  /** Per-key proxy override carried by an export (#564). */
  proxyUrl?: string;
  /** Per-key model scope (#657) carried by an export (#564). */
  modelScope?: string[];
  /** Custom-endpoint group label (#1176) carried by an export (#564). */
  groupLabel?: string;
  /** Per-key monthly budget caps (#1158) carried by an export (#564). */
  monthlyRequestCap?: number;
  monthlyTokenCap?: number;
}

/** A key/value pair on its way to becoming a ParsedKey. `platform` and
 *  `baseUrl` are set only by formats that state them outright (CSV names the
 *  platform in a column); otherwise the platform is inferred from the prefix. */
interface KeyPair {
  key: string;
  value: string;
  platform?: string;
  baseUrl?: string;
  label?: string;
  models?: ParsedModelEntry[];
  proxyUrl?: string;
  modelScope?: string[];
  groupLabel?: string;
  monthlyRequestCap?: number;
  monthlyTokenCap?: number;
}

export interface ParseResult {
  keys: ParsedKey[];
  skipped: string[];
}

export const PREFIX_MAP: Record<string, string> = {
  ACLIDE_: 'aclide',
  SPEKA_: 'speka',
  MELDPORT_: 'meldport',
  KENARI_: 'kenari',
  KIOSAPI_: 'kiosapi',
  KIOS_: 'kiosapi',
  BEATAPI_: 'beatapi',
  APINEX_: 'apinex',
  ONOMEO_: 'onomeo',
  ITERACOMPUTE_: 'iteracompute',
  BEAT_API_: 'beatapi',
  SERPSEARCH_: 'serpsearch',
  SERP_SEARCH_: 'serpsearch',
  BRAVE_SEARCH_: 'brave',
  BRAVE_: 'brave',
  TYPHOON_: 'typhoon',
  PLUGSKY_: 'plugsky',
  INFERBASE_: 'inferbase',
  SIMPLELLM_: 'simplellm',
  SIMPLE_LLM_: 'simplellm',
  OPENTYPHOON_: 'typhoon',
  OPEN_TYPHOON_: 'typhoon',
  LLMTR_: 'llmtr',
  GIZMO_: 'gizmo',
  BLOCKRUN_: 'blockrun',
  MOONDREAM_: 'moondream',
  JAMAI_: 'jamai',
  NABH_: 'nabh',
  ZRO_: 'zro',
  MOONMATH_: 'zro',
  NOVAI_: 'novai',
  APIFY_: 'apify',
  HFSPACES_: 'hfspaces',
  VAROSITY_: 'varosity',
  RIME_: 'rime',
  TYPECAST_: 'typecast',
  CARTESIA_: 'cartesia',
  SILVR_: 'silvr',
  FREETTS_: 'freetts',
  FREE_TTS_: 'freetts',
  VOIDAI_: 'voidai',
  MEGANOVA_: 'meganova',
  KADO_: 'kado',
  MUNITO_: 'munito',
  MUNITOAI_: 'munito',
  FREEINFERENCE_: 'freeinference',
  FREEMODEL_: 'freemodel',
  GOOGLE_: 'google',
  GEMINI_: 'google',
  GROQ_: 'groq',
  CEREBRAS_: 'cerebras',
  SAIL_: 'sail',
  SAILRESEARCH_: 'sail',
  SAIL_RESEARCH_: 'sail',
  ELECTRONHUB_: 'electronhub',
  ELECTRON_HUB_: 'electronhub',
  EXPERIENTIAL_: 'experiential',
  EXPERIENTIALLABS_: 'experiential',
  EXPERIENTIAL_LABS_: 'experiential',
  EXPLABS_: 'experiential',
  ROUTER9_: 'router9',
  ROUTER_9_: 'router9',
  SEPTOR_: 'septor',
  SEPTORLABS_: 'septor',
  SEPTOR_LABS_: 'septor',
  CLOD_: 'clod',
  SPEECHIFY_: 'speechify',
  ROBOFLOW_: 'roboflow',
  BLAZE_: 'blaze',
  BLAZEAPI_: 'blaze',
  LUCIDITY_: 'lucidity',
  AIRFORCE_: 'airforce',
  API_AIRFORCE_: 'airforce',
  DREAMPROMPTING_: 'dreamprompting',
  DREAM_PROMPTING_: 'dreamprompting',
  WATERFALL_: 'waterfall',
  LOGFARE_: 'logfare',
  BAI_: 'bai',
  B_AI_: 'bai',
  RADEON_: 'radeon',
  AMD_RADEON_: 'radeon',
  AMD_TOKENFACTORY_: 'radeon',
  NVIDIA_: 'nvidia',
  MISTRAL_: 'mistral',
  OPENROUTER_: 'openrouter',
  COHERE_: 'cohere',
  TAVILY_: 'tavily',
  EXA_: 'exa',
  FIRECRAWL_: 'firecrawl',
  LINKUP_: 'linkup',
  PARALLEL_: 'parallel',
  KEENABLE_: 'keenable',
  OUTCRAWL_: 'outcrawl',
  TINYFISH_: 'tinyfish',
  CLOUDFLARE_: 'cloudflare',
  ZHIPU_: 'zhipu',
  OLLAMA_: 'ollama',
  OLLAMA_CLOUD_: 'ollama',
  HF_: 'huggingface',
  HUGGINGFACE_: 'huggingface',
  OPENCODE_: 'opencode',
  AGNES_: 'agnes',
  REKA_: 'reka',
  SILICONFLOW_: 'siliconflow',
  ROUTEWAY_: 'routeway',
  BAZAARLINK_: 'bazaarlink',
  AINATIVE_: 'ainative',
  AION_: 'aion',
  AIONLABS_: 'aion',
  AION_LABS_: 'aion',
  REQUESTY_: 'requesty',
  NAVY_: 'navy',
  NAVYAI_: 'navy',
  API_NAVY_: 'navy',
  NARA_: 'nara',
  NARAROUTER_: 'nara',
  BYNARA_: 'nara',
  SEALION_: 'sealion',
  SEA_LION_: 'sealion',
  ORCAROUTER_: 'orcarouter',
  ORCA_ROUTER_: 'orcarouter',
  ORCA_: 'orcarouter',
  UNOROUTER_: 'unorouter',
  UNO_ROUTER_: 'unorouter',
  XKIRO_: 'xkiro',
  CROWLLM_: 'crowllm',
  SANDBASE_: 'sandbase',
  META_: 'meta',
  MODEL_API_: 'meta',
  CLAWROUTER_: 'clawrouter',
  '9ROUTER_': '9router',
  NINEROUTER_: '9router',
  RUNCOMPUTER_: 'runcomputer',
  FREEPI_: 'freepi',
  MODELSCOPE_: 'modelscope',
  MODEL_SCOPE_: 'modelscope',
  ANYAPI_: 'anyapi',
  ANY_API_: 'anyapi',
  POWERTOKENS_: 'powertokens',
  POWER_TOKENS_: 'powertokens',
  PUTER_: 'puter',
  CHEAPLLM_: 'cheapllm',
  LLMKIWI_: 'llmkiwi',
  LLM_KIWI_: 'llmkiwi',
  TOKENREPLY_: 'tokenreply',
  TOKEN_REPLY_: 'tokenreply',
  AIHORDE_: 'aihorde',
  QIANFAN_: 'qianfan',
  BAIDU_: 'qianfan',
  ERNIE_: 'qianfan',
  VOLCENGINE_: 'volcengine',
  VOLC_: 'volcengine',
  ARK_: 'volcengine',
  DOUBAO_: 'volcengine',
  LONGCAT_: 'longcat',
  XFYUN_: 'xfyun',
  SPARK_: 'xfyun',
  IFLYTEK_: 'xfyun',
  GONKA_: 'gonka',
  GONKABROKER_: 'gonka',
  AIHUBMIX_: 'aihubmix',
  WATSONX_: 'watsonx',
  NOUS_PORTAL_: 'nous',
  NOUS_: 'nous',
  ARLIAI_: 'arli',
  ARLI_AI_: 'arli',
  SENSENOVA_: 'sensenova',
  TOKEN_HARBOR_: 'tokenharbor',
  THK_LIVE_: 'tokenharbor',
  THK_: 'tokenharbor',
  LLM7_: 'llm7',
  AISENSE_: 'aisense',
  CLASSIFIERDEV_: 'classifierdev',
  FREEAI_: 'freeai',
  HALX_: 'halx',
  KILO_: 'kilo',
  MIXLAYER_: 'mixlayer',
  MOARK_: 'moark',
  NUTRIENT_: 'nutrient',
  OVH_: 'ovh',
  STTAI_: 'sttai',
  TANOD_: 'tanod',
};

export const AUTH_JSON_PROVIDER_MAP: Record<string, string> = {
  gemini: 'google',
  google: 'google',
  groq: 'groq',
  sail: 'sail',
  aclide: 'aclide',
  speka: 'speka',
  kenari: 'kenari',
  kiosapi: 'kiosapi',
  kios: 'kiosapi',
  beatapi: 'beatapi',
  apinex: 'apinex',
  onomeo: 'onomeo',
  iteracompute: 'iteracompute',
  serpsearch: 'serpsearch',
  brave: 'brave',
  typhoon: 'typhoon',
  plugsky: 'plugsky',
  inferbase: 'inferbase',
  simplellm: 'simplellm',
  'simple-llm': 'simplellm',
  opentyphoon: 'typhoon',
  'open-typhoon': 'typhoon',
  llmtr: 'llmtr',
  gizmo: 'gizmo',
  blockrun: 'blockrun',
  clawrouter: 'clawrouter',
  '9router': '9router',
  '9-router': '9router',
  moondream: 'moondream',
  jamai: 'jamai',
  nabh: 'nabh',
  zro: 'zro',
  moonmath: 'zro',
  'zro.moonmath.ai': 'zro',
  'moonmath.ai': 'zro',
  novai: 'novai',
  apify: 'apify',
  'api.apify.com': 'apify',
  varosity: 'varosity',
  speechflow: 'speechflow',
  cloudinary: 'cloudinary',
  nyckel: 'nyckel',
  sttai: 'sttai',
  meldport: 'meldport',
  'meldport.com': 'meldport',
  rime: 'rime',
  typecast: 'typecast',
  'typecast.ai': 'typecast',
  cartesia: 'cartesia',
  'cartesia.ai': 'cartesia',
  silvr: 'silvr',
  'silvrai.net': 'silvr',
  'rime.ai': 'rime',
  freetts: 'freetts',
  'freetts.org': 'freetts',
  'varosity.ai': 'varosity',
  freeinference: 'freeinference',
  voidai: 'voidai',
  'voidai.app': 'voidai',
  meganova: 'meganova',
  kado: 'kado',
  'kado.so': 'kado',
  munito: 'munito',
  munitoai: 'munito',
  'munito.ai': 'munito',
  'meganova.ai': 'meganova',
  'freeinference.org': 'freeinference',
  freemodel: 'freemodel',
  'freemodel.in': 'freemodel',
  'aiapi-pro.com': 'novai',
  'nabh.cloud': 'nabh',
  'sail-research': 'sail',
  sailresearch: 'sail',
  electronhub: 'electronhub',
  'electron-hub': 'electronhub',
  experiential: 'experiential',
  experientiallabs: 'experiential',
  'experiential-labs': 'experiential',
  explabs: 'experiential',
  router9: 'router9',
  'router-9': 'router9',
  septor: 'septor',
  septorlabs: 'septor',
  'septor-labs': 'septor',
  clod: 'clod',
  speechify: 'speechify',
  roboflow: 'roboflow',
  'roboflow.com': 'roboflow',
  blaze: 'blaze',
  blazeapi: 'blaze',
  lucidity: 'lucidity',
  airforce: 'airforce',
  'api.airforce': 'airforce',
  dreamprompting: 'dreamprompting',
  'dream-prompting': 'dreamprompting',
  waterfall: 'waterfall',
  logfare: 'logfare',
  bai: 'bai',
  'b-ai': 'bai',
  radeon: 'radeon',
  'radeon-cloud': 'radeon',
  'amd-radeon': 'radeon',
  'amd-tokenfactory': 'radeon',
  openrouter: 'openrouter',
  'ollama-cloud': 'ollama',
  ollama: 'ollama',
  nvidia: 'nvidia',
  'opencode-zen': 'opencode',
  opencode: 'opencode',
  aion: 'aion',
  'aion-labs': 'aion',
  aionlabs: 'aion',
  requesty: 'requesty',
  navy: 'navy',
  navyai: 'navy',
  'api-navy': 'navy',
  nara: 'nara',
  bynara: 'nara',
  'nara-router': 'nara',
  sealion: 'sealion',
  'sea-lion': 'sealion',
  orcarouter: 'orcarouter',
  'orca-router': 'orcarouter',
  orca: 'orcarouter',
  unorouter: 'unorouter',
  'uno-router': 'unorouter',
  xkiro: 'xkiro',
  crowllm: 'crowllm',
  sandbase: 'sandbase',
  meta: 'meta',
  'meta-model-api': 'meta',
  runcomputer: 'runcomputer',
  freepi: 'freepi',
  modelscope: 'modelscope',
  'model-scope': 'modelscope',
  anyapi: 'anyapi',
  'any-api': 'anyapi',
  powertokens: 'powertokens',
  'power-tokens': 'powertokens',
  puter: 'puter',
  cheapllm: 'cheapllm',
  'cheapllm.shop': 'cheapllm',
  llmkiwi: 'llmkiwi',
  'llm.kiwi': 'llmkiwi',
  tokenreply: 'tokenreply',
  'tokenreply.com': 'tokenreply',
  qianfan: 'qianfan',
  baidu: 'qianfan',
  ernie: 'qianfan',
  volcengine: 'volcengine',
  volc: 'volcengine',
  ark: 'volcengine',
  doubao: 'volcengine',
  longcat: 'longcat',
  xfyun: 'xfyun',
  spark: 'xfyun',
  iflytek: 'xfyun',
  tavily: 'tavily',
  exa: 'exa',
  firecrawl: 'firecrawl',
  linkup: 'linkup',
  parallel: 'parallel',
  keenable: 'keenable',
  gonka: 'gonka',
  gonkabroker: 'gonka',
  aihubmix: 'aihubmix',
  watsonx: 'watsonx',
  nous: 'nous',
  nousportal: 'nous',
  arli: 'arli',
  'meganova-ai': 'meganova',
  mixlayer: 'mixlayer',
  moark: 'moark',
  sensenova: 'sensenova',
  tokenharbor: 'tokenharbor',
  'token-harbor': 'tokenharbor',
  llm7: 'llm7',
  agnes: 'agnes',
  routeway: 'routeway',
  bazaarlink: 'bazaarlink',
  kilo: 'kilo',
  'kilo-code': 'kilo',
  zhipu: 'zhipu',
  'z-ai': 'zhipu',
  cohere: 'cohere',
  outcrawl: 'outcrawl',
  tinyfish: 'tinyfish',
};

export function detectPlatform(prefix: string): string | null {
  return PREFIX_MAP[prefix] ?? null;
}

/** NVIDIA keys are minted as `nvapi-…` and AMD Radeon (TokenFactory) keys as
 * `rc-` + 48 hex chars; neither carries an env-name prefix to detect from,
 * so a bare pasted value would otherwise import with no platform. */
export function detectPlatformFromValue(value: string): string | null {
  if (/^nvapi-[A-Za-z0-9_-]{8,}/.test(value)) return 'nvidia';
  if (/^rc-[0-9a-f]{48}$/i.test(value)) return 'radeon';
  return null;
}

export function parseDotEnv(content: string): Array<{ key: string; value: string }> {
  let text = content;
  if (text.charCodeAt(0) === 0xfeff) text = text.slice(1);
  text = text.replace(/\r\n/g, '\n');

  const result = new Map<string, string>();
  for (let line of text.split('\n')) {
    line = line.trim();
    if (!line || line.startsWith('#')) continue;
    // A shell-sourced .env writes `export NAME=value`; the name is NAME, not
    // `export NAME`, or the provider prefix is never recognised.
    line = line.replace(/^export\s+/, '');

    const eqIndex = line.indexOf('=');
    if (eqIndex === -1) continue;

    const key = line.slice(0, eqIndex).trim();
    let value = line.slice(eqIndex + 1).trimStart();
    // A quoted value ends at its closing quote; whatever follows is an inline
    // comment, not part of the credential. Matching on endsWith instead meant
    // `KEY="secret" # note` failed the quoted test, took the unquoted branch,
    // and imported the key with its quote characters still attached.
    const quote = value.startsWith('"') || value.startsWith("'") ? value[0] : '';
    const closeIndex = quote ? value.indexOf(quote, 1) : -1;

    if (closeIndex !== -1) {
      value = value.slice(1, closeIndex);
    } else {
      const commentIndex = value.indexOf(' #');
      if (commentIndex !== -1) value = value.slice(0, commentIndex);
      value = value.trimEnd();
      // A dropped closing quote (`KEY="sk-abc`, typically from editor auto-
      // quoting or a truncated paste) left the `"` glued to the credential,
      // and every request with it failed upstream 401 with a message that
      // never mentions the stray quote. No API key starts with a quote
      // character, so dropping the opener is always safe.
      if (quote) value = value.slice(1);
    }

    result.set(key, value);
  }

  return Array.from(result.entries()).map(([key, value]) => ({ key, value }));
}

export function stripJsoncComments(text: string): string {
  const out: string[] = [];
  let i = 0;

  while (i < text.length) {
    if (text[i] === '"') {
      out.push('"');
      i++;
      while (i < text.length) {
        out.push(text[i]);
        if (text[i] === '\\') {
          i++;
          if (i < text.length) {
            out.push(text[i]);
            i++;
          }
        } else if (text[i] === '"') {
          i++;
          break;
        } else {
          i++;
        }
      }
      continue;
    }

    if (text[i] === '/' && text[i + 1] === '/') {
      i += 2;
      while (i < text.length && text[i] !== '\n') i++;
      continue;
    }

    if (text[i] === '/' && text[i + 1] === '*') {
      i += 2;
      while (i + 1 < text.length && !(text[i] === '*' && text[i + 1] === '/')) i++;
      i += 2;
      continue;
    }

    out.push(text[i]);
    i++;
  }

  return out.join('');
}

export function stripTrailingCommas(text: string): string {
  const out: string[] = [];
  let i = 0;

  while (i < text.length) {
    if (text[i] === '"') {
      out.push('"');
      i++;
      while (i < text.length) {
        out.push(text[i]);
        if (text[i] === '\\') {
          i++;
          if (i < text.length) {
            out.push(text[i]);
            i++;
          }
        } else if (text[i] === '"') {
          i++;
          break;
        } else {
          i++;
        }
      }
      continue;
    }

    if (text[i] === ',') {
      let j = i + 1;
      while (j < text.length && /\s/.test(text[j]!)) j++;
      if (text[j] === '}' || text[j] === ']') {
        i++;
        continue;
      }
    }

    out.push(text[i]);
    i++;
  }

  return out.join('');
}

export function parseJson(content: string): Array<{ key: string; value: string }> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(content);
  } catch {
    return [];
  }

  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    return [];
  }

  return Object.entries(parsed)
    .filter((entry): entry is [string, string] => typeof entry[1] === 'string')
    .map(([key, value]) => ({ key, value }));
}

const MODEL_KINDS = new Set<ParsedModelEntry['kind']>(['embedding', 'image', 'audio', 'transcription']);

function normalizeModelScope(ids: unknown): string[] | undefined {
  if (!Array.isArray(ids)) return undefined;
  const out: string[] = [];
  const seen = new Set<string>();
  for (const raw of ids) {
    if (typeof raw !== 'string') continue;
    const id = raw.trim();
    if (!id || seen.has(id)) continue;
    seen.add(id);
    out.push(id);
  }
  return out.length > 0 ? out : undefined;
}

function parseModelScopeText(raw: string): string[] | undefined {
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  if (trimmed.startsWith('[')) {
    try {
      return normalizeModelScope(JSON.parse(trimmed));
    } catch { /* fall through to the comma-separated form */ }
  }
  return normalizeModelScope(trimmed.split(','));
}

function normalizeModelEntries(raw: unknown): ParsedModelEntry[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const entries: ParsedModelEntry[] = [];
  const seen = new Set<string>();
  for (const item of raw) {
    let id = '';
    let supportsTools: boolean | undefined;
    let supportsVision: boolean | undefined;
    let kind: ParsedModelEntry['kind'];
    if (typeof item === 'string') {
      id = item.trim();
    } else if (typeof item === 'object' && item !== null) {
      const row = item as Record<string, unknown>;
      const rawId = typeof row.id === 'string' ? row.id : typeof row.model === 'string' ? row.model : '';
      id = rawId.trim();
      if (typeof row.supportsTools === 'boolean') supportsTools = row.supportsTools;
      if (typeof row.supportsVision === 'boolean') supportsVision = row.supportsVision;
      if (typeof row.kind === 'string' && MODEL_KINDS.has(row.kind as ParsedModelEntry['kind'])) {
        kind = row.kind as ParsedModelEntry['kind'];
      }
    }
    if (!id || seen.has(id)) continue;
    seen.add(id);
    entries.push({
      id,
      ...(supportsTools !== undefined ? { supportsTools } : {}),
      ...(supportsVision !== undefined ? { supportsVision } : {}),
      ...(kind !== undefined ? { kind } : {}),
    });
  }
  return entries.length > 0 ? entries : undefined;
}

function parseModelEntriesText(raw: string): ParsedModelEntry[] | undefined {
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  if (trimmed.startsWith('[')) {
    try {
      const parsed = normalizeModelEntries(JSON.parse(trimmed));
      if (parsed) return parsed;
    } catch { /* fall through to the comma-separated form */ }
  }
  return parseModelList(trimmed);
}

function parseCapText(raw: string): number | undefined {
  const trimmed = raw.trim();
  if (!/^\d+$/.test(trimmed)) return undefined;
  const n = Number(trimmed);
  return Number.isSafeInteger(n) ? n : undefined;
}

/**
 * Parse the LibrePool export JSON format:
 * { version: 1|2, exportedAt, source, keys: [{ platform, key, label, baseUrl?, ... }] }
 * Older version-1 files lack the optional per-key fields (#564); they still
 * parse exactly as before.
 */
export function parseExportJson(content: string): ParseResult | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(content);
  } catch {
    return null;
  }

  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    return null;
  }

  const obj = parsed as Record<string, unknown>;
  if (!('keys' in obj) || !Array.isArray(obj.keys)) {
    return null;
  }

  // Validate it looks like our export format (has version + keys array of objects)
  const keys = obj.keys as unknown[];
  if (keys.length > 0 && typeof keys[0] === 'object' && keys[0] !== null && 'platform' in (keys[0] as any) && 'key' in (keys[0] as any)) {
    const result: ParseResult = { keys: [], skipped: [] };
    for (const entry of keys) {
      if (typeof entry !== 'object' || entry === null) continue;
      const row = entry as Record<string, unknown>;
      const platform = typeof row.platform === 'string' ? row.platform : null;
      const keyValue = typeof row.key === 'string' ? row.key : '';
      const label = typeof row.label === 'string' ? row.label : platform ?? 'imported';

      if (!keyValue.trim()) {
        result.skipped.push(`${label}: empty key value`);
        continue;
      }

      const prefix = platform
        ? (Object.entries(PREFIX_MAP).find(([, v]) => v === platform)?.[0] ?? `${platform.toUpperCase()}_`)
        : '';
      const baseUrl = typeof row.baseUrl === 'string' ? row.baseUrl.trim() : '';
      const proxyUrl = typeof row.proxyUrl === 'string' ? row.proxyUrl.trim() : '';
      const groupLabel = typeof row.groupLabel === 'string' ? row.groupLabel.trim() : '';
      const modelScope = normalizeModelScope(row.modelScope);
      const models = normalizeModelEntries(row.models);
      const monthlyRequestCap = typeof row.monthlyRequestCap === 'number'
        && Number.isInteger(row.monthlyRequestCap) && row.monthlyRequestCap >= 0
        ? row.monthlyRequestCap : undefined;
      const monthlyTokenCap = typeof row.monthlyTokenCap === 'number'
        && Number.isInteger(row.monthlyTokenCap) && row.monthlyTokenCap >= 0
        ? row.monthlyTokenCap : undefined;
      result.keys.push({
        rawKey: `${label}=${keyValue}`,
        prefix,
        platform,
        label,
        ...(baseUrl ? { baseUrl } : {}),
        ...(proxyUrl ? { proxyUrl } : {}),
        ...(modelScope ? { modelScope } : {}),
        ...(groupLabel ? { groupLabel } : {}),
        ...(monthlyRequestCap !== undefined ? { monthlyRequestCap } : {}),
        ...(monthlyTokenCap !== undefined ? { monthlyTokenCap } : {}),
        ...(models ? { models } : {}),
      });
    }
    return result;
  }

  return null;
}

/**
 * Split one CSV line into fields honouring RFC 4180 quoting: a quoted field
 * may contain commas and `""` escapes. Our own CSV export quotes every cell
 * and escapes quotes in labels, so a label like `work, primary` or `say "hi"`
 * is routine — the previous single regex could not represent those lines and
 * silently dropped the whole row on re-import.
 */
function splitCsvLine(line: string): string[] {
  const fields: string[] = [];
  let cur = '';
  let inQuotes = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (inQuotes) {
      if (ch === '"') {
        if (line[i + 1] === '"') { cur += '"'; i++; }
        else inQuotes = false;
      } else cur += ch;
    } else if (ch === '"') {
      inQuotes = true;
    } else if (ch === ',') {
      fields.push(cur);
      cur = '';
    } else cur += ch;
  }
  fields.push(cur);
  return fields;
}

/**
 * Split CSV input into complete records, keeping line breaks inside quoted
 * fields for splitCsvLine() to parse as part of the field value.
 */
function splitCsvRecords(content: string): string[] {
  const records: string[] = [];
  let recordStart = 0;
  let inQuotes = false;

  for (let i = 0; i < content.length; i++) {
    const ch = content[i];
    if (ch === '"') {
      if (inQuotes && content[i + 1] === '"') {
        i++;
      } else {
        inQuotes = !inQuotes;
      }
    } else if (!inQuotes && (ch === '\n' || (ch === '\r' && content[i + 1] === '\n'))) {
      records.push(content.slice(recordStart, i));
      if (ch === '\r') i++;
      recordStart = i + 1;
    }
  }

  records.push(content.slice(recordStart));
  return records.filter(record => record.trim());
}

/**
 * Parse CSV format: platform,key,label[,base_url,...] (with optional header
 * row). The trailing base_url column is what makes a 'custom' row importable —
 * an endpoint is identified by its URL, so a custom key without one is
 * orphaned. Newer exports (#564) append proxy_url, model_scope, group_label,
 * monthly_request_cap, monthly_token_cap and models columns; older three- and
 * four-column files still parse because columns after base_url are optional.
 */
export function parseCsv(content: string): KeyPair[] {
  const records = splitCsvRecords(content);
  if (records.length === 0) return [];

  const result: KeyPair[] = [];

  // Skip header row if it looks like a CSV header, and map columns by name so
  // future column additions stay backwards-compatible.
  const hasHeader = records[0]!.toLowerCase().startsWith('platform,');
  const header = hasHeader
    ? splitCsvLine(records[0]!).map(cell => cell.trim().toLowerCase())
    : null;
  const startIdx = hasHeader ? 1 : 0;
  const col = (name: string, fallback: number): number => {
    if (!header) return fallback;
    const idx = header.indexOf(name);
    return idx >= 0 ? idx : -1;
  };
  const iPlatform = col('platform', 0);
  const iKey = col('key', 1);
  const iLabel = col('label', 2);
  const iBaseUrl = col('base_url', 3);
  const iProxy = col('proxy_url', 4);
  const iScope = col('model_scope', 5);
  const iGroup = col('group_label', 6);
  const iReqCap = col('monthly_request_cap', 7);
  const iTokCap = col('monthly_token_cap', 8);
  const iModels = col('models', 9);
  const cell = (fields: string[], idx: number): string => (idx >= 0 ? (fields[idx] ?? '').trim() : '');

  for (let i = startIdx; i < records.length; i++) {
    const fields = splitCsvLine(records[i]!);
    const platform = cell(fields, iPlatform);
    const key = cell(fields, iKey);
    // Undo the export's CSV formula guard (a leading ' before =, +, -, @, tab
    // or CR) so a guarded free-text field comes back as the user typed it.
    const unguard = (v: string) => v.replace(/^'(?=[=+\-@\t\r])/, '');
    const label = unguard(cell(fields, iLabel));
    const baseUrl = unguard(cell(fields, iBaseUrl));
    const proxyUrl = unguard(cell(fields, iProxy));
    const modelScope = parseModelScopeText(unguard(cell(fields, iScope)));
    const groupLabel = unguard(cell(fields, iGroup));
    const monthlyRequestCap = parseCapText(cell(fields, iReqCap));
    const monthlyTokenCap = parseCapText(cell(fields, iTokCap));
    const models = parseModelEntriesText(unguard(cell(fields, iModels)));

    if (!key || !platform) continue;

    const envKey = `${platform.toUpperCase()}_KEY`;
    // Name the platform outright rather than re-deriving it from the prefix:
    // 'custom' has no PREFIX_MAP entry, so inference would drop the row.
    // The label (column 3) is carried so an export→import round trip keeps
    // display names: without it every groq key came back named GROQ_KEY.
    result.push({
      key: envKey,
      value: key,
      platform,
      ...(label ? { label } : {}),
      ...(baseUrl ? { baseUrl } : {}),
      ...(proxyUrl ? { proxyUrl } : {}),
      ...(modelScope ? { modelScope } : {}),
      ...(groupLabel ? { groupLabel } : {}),
      ...(monthlyRequestCap !== undefined ? { monthlyRequestCap } : {}),
      ...(monthlyTokenCap !== undefined ? { monthlyTokenCap } : {}),
      ...(models ? { models } : {}),
    });
  }

  return result;
}

export function parseAuthJson(content: string): ParseResult {
  let parsed: unknown;
  try {
    parsed = JSON.parse(content);
  } catch {
    return { keys: [], skipped: [] };
  }

  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    return { keys: [], skipped: [] };
  }

  const pool = (parsed as Record<string, unknown>).credential_pool;
  if (typeof pool !== 'object' || pool === null || Array.isArray(pool)) {
    return { keys: [], skipped: [] };
  }

  const keys: ParsedKey[] = [];
  const skipped: string[] = [];

  for (const [providerName, credentials] of Object.entries(pool)) {
    if (!Array.isArray(credentials)) {
      skipped.push(`${providerName}: not an array`);
      continue;
    }

    for (const credential of credentials) {
      if (typeof credential !== 'object' || credential === null) continue;
      const row = credential as Record<string, unknown>;
      const label = typeof row.label === 'string'
        ? row.label
        : typeof row.id === 'string'
          ? row.id
          : providerName;

      if ('auth_type' in row && row.auth_type !== 'api_key') {
        skipped.push(`${providerName}/${label}: auth_type is ${String(row.auth_type)}`);
        continue;
      }
      if (typeof row.access_token !== 'string' || row.access_token.trim() === '') {
        skipped.push(`${providerName}/${label}: no access_token`);
        continue;
      }

      const platform = AUTH_JSON_PROVIDER_MAP[providerName] ?? detectPlatformFromValue(row.access_token.trim());
      if (!platform) {
        skipped.push(`${providerName}/${label}: no platform mapping`);
        continue;
      }

      const prefix = Object.entries(PREFIX_MAP).find(([, value]) => value === platform)?.[0] ?? `${platform.toUpperCase()}_`;
      keys.push({ rawKey: `${label}=${row.access_token}`, prefix, platform });
    }
  }

  return { keys, skipped };
}

/**
 * Parse a comma-separated model list (#382). Trailing `-TOOLS` / `-VISION`
 * suffixes — either order, possibly both — strip off the stored id and set the
 * matching capability flag. Trailing ONLY: a TOOLS/VISION inside the id is
 * part of the id, and the suffixes are uppercase by convention so a real model
 * id ending in `-tools` is never mangled.
 */
export function parseModelList(value: string): ParsedModelEntry[] {
  const entries: ParsedModelEntry[] = [];
  const seen = new Set<string>();
  for (const raw of value.split(',')) {
    let id = raw.trim();
    let tools: boolean | undefined;
    let vision: boolean | undefined;
    let kind: ParsedModelEntry['kind'];
    for (;;) {
      // Explicit negatives come before their positive suffix because
      // `-NO-TOOLS` ends with `-TOOLS`.
      if (id.endsWith('-NO-TOOLS')) { tools = false; id = id.slice(0, -'-NO-TOOLS'.length); }
      else if (id.endsWith('-NOTOOLS')) { tools = false; id = id.slice(0, -'-NOTOOLS'.length); }
      else if (id.endsWith('-TOOLS')) { tools = true; id = id.slice(0, -'-TOOLS'.length); }
      else if (id.endsWith('-NO-VISION')) { vision = false; id = id.slice(0, -'-NO-VISION'.length); }
      else if (id.endsWith('-NOVISION')) { vision = false; id = id.slice(0, -'-NOVISION'.length); }
      else if (id.endsWith('-VISION')) { vision = true; id = id.slice(0, -'-VISION'.length); }
      else if (id.endsWith('-EMBEDDING')) { kind = 'embedding'; id = id.slice(0, -'-EMBEDDING'.length); }
      else if (id.endsWith('-TRANSCRIPTION')) { kind = 'transcription'; id = id.slice(0, -'-TRANSCRIPTION'.length); }
      else if (id.endsWith('-IMAGE')) { kind = 'image'; id = id.slice(0, -'-IMAGE'.length); }
      else if (id.endsWith('-AUDIO')) { kind = 'audio'; id = id.slice(0, -'-AUDIO'.length); }
      else break;
    }
    if (!id || seen.has(id)) continue;
    seen.add(id);
    entries.push({
      id,
      ...(tools !== undefined ? { supportsTools: tools } : {}),
      ...(vision !== undefined ? { supportsVision: vision } : {}),
      ...(kind !== undefined ? { kind } : {}),
    });
  }
  return entries;
}

interface CustomEnvFold {
  pairs: KeyPair[];
  skipped: string[];
}

/**
 * Fold the paired CUSTOM_<n>_BASE_URL / CUSTOM_<n>_KEY lines the .env export
 * writes back into one custom key carrying its endpoint. A plain `CUSTOM_KEY=`
 * with no URL beside it stays unpaired and is skipped downstream, which is the
 * honest outcome: there is no endpoint to attach it to.
 *
 * Model lists ride the same conventions (#382): `CUSTOM_<n>_MODELS=` attaches
 * to the CUSTOM_<n> pair, and `<PREFIX>_CUSTOM_MODELS=` turns a
 * `<PREFIX>_BASE_URL` + `<PREFIX>_API_KEY` (or `<PREFIX>_KEY`) pair in the
 * same paste into a custom endpoint carrying those models. A bare
 * `<PREFIX>_BASE_URL` without a models line beside it keeps its old meaning —
 * only the explicit models declaration makes the trio endpoint-defining.
 * A models line that pairs with nothing is consumed and reported, never
 * imported as if its value were a key.
 */
interface EnvKeyMetadata {
  proxyUrl?: string;
  modelScope?: string[];
  groupLabel?: string;
  monthlyRequestCap?: number;
  monthlyTokenCap?: number;
}

const ENV_META_SUFFIXES: ReadonlyArray<readonly [string, keyof EnvKeyMetadata]> = [
  ['_MONTHLY_REQUEST_CAP', 'monthlyRequestCap'],
  ['_MONTHLY_TOKEN_CAP', 'monthlyTokenCap'],
  ['_MODEL_SCOPE', 'modelScope'],
  ['_PROXY_URL', 'proxyUrl'],
  ['_GROUP_LABEL', 'groupLabel'],
];

function parseEnvMetadataValue(field: keyof EnvKeyMetadata, raw: string): EnvKeyMetadata[keyof EnvKeyMetadata] {
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  if (field === 'modelScope') return parseModelScopeText(trimmed);
  if (field === 'monthlyRequestCap' || field === 'monthlyTokenCap') return parseCapText(trimmed);
  return trimmed;
}

/**
 * Pull the per-key metadata lines the export writes (#564) out of a dotenv
 * paste. `GROQ_KEY_PROXY_URL` / `CUSTOM_1_MODEL_SCOPE` name the key line they
 * belong to by stem, so they are consumed before the remaining lines are
 * treated as credentials and attached to the matching pair.
 */
function extractEnvMetadata(pairs: Array<{ key: string; value: string }>): {
  pairs: Array<{ key: string; value: string }>;
  metaByStem: Map<string, EnvKeyMetadata>;
} {
  const metaByStem = new Map<string, EnvKeyMetadata>();
  const cleaned: Array<{ key: string; value: string }> = [];
  for (const pair of pairs) {
    const upper = pair.key.toUpperCase();
    let matched: { stem: string; field: keyof EnvKeyMetadata } | null = null;
    for (const [suffix, field] of ENV_META_SUFFIXES) {
      if (upper.endsWith(suffix) && upper.length > suffix.length) {
        matched = { stem: upper.slice(0, -suffix.length), field };
        break;
      }
    }
    if (!matched) {
      cleaned.push(pair);
      continue;
    }
    // Always consume the line, even when its value is malformed, so it can
    // never fall through and be imported as a credential.
    const value = parseEnvMetadataValue(matched.field, pair.value);
    if (value !== undefined) {
      const current = metaByStem.get(matched.stem) ?? {};
      (current as Record<string, unknown>)[matched.field] = value;
      metaByStem.set(matched.stem, current);
    }
  }
  return { pairs: cleaned, metaByStem };
}

function mergeEnvMetadata(...sources: Array<EnvKeyMetadata | undefined>): EnvKeyMetadata {
  const merged: EnvKeyMetadata = {};
  for (const source of sources) {
    if (!source) continue;
    if (source.proxyUrl !== undefined) merged.proxyUrl = source.proxyUrl;
    if (source.modelScope !== undefined) merged.modelScope = source.modelScope;
    if (source.groupLabel !== undefined) merged.groupLabel = source.groupLabel;
    if (source.monthlyRequestCap !== undefined) merged.monthlyRequestCap = source.monthlyRequestCap;
    if (source.monthlyTokenCap !== undefined) merged.monthlyTokenCap = source.monthlyTokenCap;
  }
  return merged;
}

function pairCustomEndpointEnv(pairs: Array<{ key: string; value: string }>): CustomEnvFold {
  const { pairs: keyPairs, metaByStem } = extractEnvMetadata(pairs);
  const metaFor = (stems: string[]): EnvKeyMetadata => mergeEnvMetadata(
    ...stems.map(stem => metaByStem.get(stem.toUpperCase())),
  );
  const baseUrls = new Map<string, string>();
  const modelLists = new Map<string, ParsedModelEntry[]>();
  const prefixModels = new Map<string, ParsedModelEntry[]>();
  for (const { key, value } of keyPairs) {
    const upper = key.toUpperCase();
    let m = upper.match(/^CUSTOM_(.+)_BASE_URL$/);
    if (m && value.trim()) { baseUrls.set(m[1]!, value.trim()); continue; }
    m = upper.match(/^CUSTOM_(.+)_MODELS$/);
    if (m) { modelLists.set(m[1]!, parseModelList(value)); continue; }
    m = upper.match(/^(.+)_CUSTOM_MODELS$/);
    if (m) prefixModels.set(m[1]!, parseModelList(value));
  }
  const prefixUrls = new Map<string, string>();
  for (const { key, value } of keyPairs) {
    const m = key.toUpperCase().match(/^(.+)_BASE_URL$/);
    if (m && prefixModels.has(m[1]!) && value.trim()) prefixUrls.set(m[1]!, value.trim());
  }
  if (baseUrls.size === 0 && modelLists.size === 0 && prefixModels.size === 0 && metaByStem.size === 0) {
    return { pairs: keyPairs, skipped: [] };
  }

  const out: KeyPair[] = [];
  const attachedLists = new Set<string>();
  const attachedPrefixes = new Set<string>();
  for (const pair of keyPairs) {
    const upper = pair.key.toUpperCase();
    if (/^CUSTOM_.+_BASE_URL$/.test(upper)) continue; // consumed above
    if (/^CUSTOM_.+_MODELS$/.test(upper) || /^.+_CUSTOM_MODELS$/.test(upper)) continue; // consumed above
    const urlMatch = upper.match(/^(.+)_BASE_URL$/);
    if (urlMatch && prefixUrls.has(urlMatch[1]!)) continue; // consumed above

    const customMatch = upper.match(/^CUSTOM_(.+)_KEY$/);
    const customUrl = customMatch ? baseUrls.get(customMatch[1]!) : undefined;
    if (customMatch && customUrl) {
      const models = modelLists.get(customMatch[1]!);
      if (models !== undefined) attachedLists.add(customMatch[1]!);
      const meta = metaFor([`CUSTOM_${customMatch[1]}`, pair.key]);
      out.push({
        ...pair,
        platform: 'custom',
        baseUrl: customUrl,
        ...(models?.length ? { models } : {}),
        ...meta,
      });
      continue;
    }

    // Both spellings can name the endpoint prefix (`X_API_KEY` → X, but also
    // `X_API_KEY` → X_API when the paste used X_API_BASE_URL), so try each.
    const prefixCandidates = [upper.match(/^(.+)_API_KEY$/), upper.match(/^(.+)_KEY$/)];
    let folded = false;
    for (const candidate of prefixCandidates) {
      const prefixUrl = candidate ? prefixUrls.get(candidate[1]!) : undefined;
      if (!candidate || !prefixUrl) continue;
      // A second key line for the same prefix is another credential of the
      // pool; the model list attaches once.
      const models = attachedPrefixes.has(candidate[1]!) ? undefined : prefixModels.get(candidate[1]!);
      attachedPrefixes.add(candidate[1]!);
      const meta = metaFor([candidate[1]!, pair.key]);
      out.push({
        ...pair,
        platform: 'custom',
        baseUrl: prefixUrl,
        ...(models?.length ? { models } : {}),
        ...meta,
      });
      folded = true;
      break;
    }
    if (folded) continue;

    const customStemMatch = upper.match(/^CUSTOM_(.+)_KEY$/);
    const meta = metaFor([
      ...(customStemMatch ? [`CUSTOM_${customStemMatch[1]}`] : []),
      pair.key,
    ]);
    out.push({ ...pair, ...meta });
  }

  const skipped: string[] = [];
  for (const n of modelLists.keys()) {
    if (!attachedLists.has(n)) skipped.push(`CUSTOM_${n}_MODELS: no CUSTOM_${n}_BASE_URL / CUSTOM_${n}_KEY pair to attach to`);
  }
  for (const p of prefixModels.keys()) {
    if (!attachedPrefixes.has(p)) skipped.push(`${p}_CUSTOM_MODELS: needs ${p}_BASE_URL and ${p}_API_KEY (or ${p}_KEY) in the same paste`);
  }
  return { pairs: out, skipped };
}

function extractPrefix(key: string): string {
  const upper = key.toUpperCase();
  const direct = Object.keys(PREFIX_MAP)
    .sort((a, b) => b.length - a.length)
    .find(prefix => upper.startsWith(prefix));
  if (direct) return direct;

  const firstUnderscore = upper.indexOf('_');
  if (firstUnderscore === -1) return '';
  const candidate = upper.slice(0, firstUnderscore + 1);
  const rest = upper.slice(firstUnderscore + 1);
  return rest.includes('_') ? candidate : '';
}

export function looksLikeApiKey(value: string): boolean {
  if (value.length < 8) return false;
  const lower = value.toLowerCase();
  if (['true', 'false', 'yes', 'no'].includes(lower)) return false;
  if (/^-?\d+(\.\d+)?$/.test(value)) return false;
  if (/^https?:\/\//i.test(value)) return false;
  if (value.includes('/')) return false;
  return /[a-z]/i.test(value);
}

function toParsedKeys(pairs: KeyPair[]): ParseResult {
  const keys: ParsedKey[] = [];
  const skipped: string[] = [];

  const project = pairs.find(pair => pair.key.toUpperCase() === 'JAMAI_PROJECT_ID')?.value.trim();
  const watsonxProject = pairs.find(pair => pair.key.toUpperCase() === 'WATSONX_PROJECT_ID')?.value.trim();
  for (const {
    key, value: rawValue, platform: statedPlatform, baseUrl, label, models,
    proxyUrl, modelScope, groupLabel, monthlyRequestCap, monthlyTokenCap,
  } of pairs) {
    // Project metadata is not itself a credential. Support the SDK's paired
    // environment fields as well as our encrypted/exported composite value.
    if (key.toUpperCase() === 'JAMAI_PROJECT_ID') continue;
    // watsonx.ai takes the same composite form (project_id:api_key); its
    // region URL and token/space metadata are not credentials and must never
    // be imported as keys — WATSONX_URL would otherwise match the WATSONX_
    // prefix and be stored as a watsonx key.
    if (key.toUpperCase() === 'WATSONX_PROJECT_ID') continue;
    if (/^WATSONX_(URL|TOKEN|DEPLOYMENT_SPACE_ID|ZENAPIKEY)$/i.test(key)) continue;
    const value = project && /^JAMAI_(API_KEY|PAT|KEY)$/i.test(key) && !rawValue.includes(':')
      ? `${project}:${rawValue.trim()}`
      : watsonxProject && /^WATSONX_(APIKEY|API_KEY|KEY)$/i.test(key) && !rawValue.includes(':')
        ? `${watsonxProject}:${rawValue.trim()}` : rawValue;
    const prefix = extractPrefix(key);
    const platform = statedPlatform ?? (/^CLOUDINARY_URL$/i.test(key) ? 'cloudinary' : /^NYCKEL_(API_)?KEY$/i.test(key) ? 'nyckel' : /^SPEECHFLOW_(API_)?KEY$/i.test(key) ? 'speechflow' : detectPlatform(prefix)) ?? detectPlatformFromValue(value);
    // The name before `=` becomes the stored label (splitRawKey in the import
    // route). Formats that carry a display name — export JSON and CSV column 3
    // — use it here, exactly as parseExportJson does, so an export/import
    // round trip does not rename every key to the generated <PLATFORM>_KEY.
    const name = label?.trim() || key;

    if (platform) {
      keys.push({
        rawKey: `${name}=${value}`, prefix, platform,
        ...(label ? { label } : {}),
        ...(baseUrl ? { baseUrl } : {}),
        ...(models?.length ? { models } : {}),
        ...(proxyUrl ? { proxyUrl } : {}),
        ...(modelScope?.length ? { modelScope } : {}),
        ...(groupLabel ? { groupLabel } : {}),
        ...(monthlyRequestCap !== undefined ? { monthlyRequestCap } : {}),
        ...(monthlyTokenCap !== undefined ? { monthlyTokenCap } : {}),
      });
      continue;
    }

    if (looksLikeApiKey(value)) {
      keys.push({
        rawKey: `${name}=${value}`, prefix, platform: null,
        ...(label ? { label } : {}),
        ...(proxyUrl ? { proxyUrl } : {}),
        ...(modelScope?.length ? { modelScope } : {}),
        ...(groupLabel ? { groupLabel } : {}),
        ...(monthlyRequestCap !== undefined ? { monthlyRequestCap } : {}),
        ...(monthlyTokenCap !== undefined ? { monthlyTokenCap } : {}),
      });
    } else {
      skipped.push(`${key}: value does not look like an API key`);
    }
  }

  return { keys, skipped };
}

function parseEnvText(text: string): ParseResult {
  const folded = pairCustomEndpointEnv(parseDotEnv(text));
  const result = toParsedKeys(folded.pairs);
  return { keys: result.keys, skipped: [...result.skipped, ...folded.skipped] };
}

export function parseKeysFromFile(content: string, filename: string): ParseResult {
  let text = content;
  if (text.charCodeAt(0) === 0xfeff) text = text.slice(1);
  text = text.replace(/\r\n/g, '\n');

  const ext = filename.includes('.') ? filename.slice(filename.lastIndexOf('.')).toLowerCase() : '';
  if (ext === '.json' || ext === '.jsonc') {
    const clean = stripTrailingCommas(stripJsoncComments(text));

    // Check for LibrePool export format first (version + keys array)
    const exportResult = parseExportJson(clean);
    if (exportResult) return exportResult;

    let parsed: unknown;
    try {
      parsed = JSON.parse(clean);
    } catch {
      return parseEnvText(text);
    }
    if (typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed) && 'credential_pool' in parsed) {
      return parseAuthJson(clean);
    }
    return toParsedKeys(parseJson(clean));
  }

  if (ext === '.csv') {
    return toParsedKeys(parseCsv(text));
  }

  return parseEnvText(text);
}
