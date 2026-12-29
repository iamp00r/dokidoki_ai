import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import Anthropic from '@anthropic-ai/sdk';
import OpenAI from 'openai';
import { GoogleGenAI } from '@google/genai';
import { tidy, tidyScene, toBlocks } from './tidy.js';
import { CHARACTERS, PLACES, TOPICS, PRACTICE } from './characters.js';

const ROOT = path.dirname(fileURLToPath(import.meta.url));
const envFile = path.join(ROOT, '.env');
if (fs.existsSync(envFile)) {
  for (const line of fs.readFileSync(envFile, 'utf8').replace(/^\uFEFF/, '').split(/\r?\n/)) {
    const m = line.match(/^\s*([A-Z_]+)\s*=\s*(.*?)\s*$/);
    if (m && m[2]) process.env[m[1]] = m[2].replace(/^(["'])(.*)\1$/, '$2');
  }
}
const E = process.env;
const PORT = Number(E.PORT) || 3000;
const MODELS = {
  gpt: E.OPENAI_MODEL || 'gpt-6-luna',
  gemini: E.GEMINI_MODEL || 'gemini-3.5-flash-lite',
  claude: E.ANTHROPIC_MODEL || 'claude-sonnet-5-6'
};
const opts = { timeout: 120_000, maxRetries: 2 };
const clients = {
  gpt: E.OPENAI_API_KEY ? new OpenAI({ apiKey: E.OPENAI_API_KEY, ...opts }) : null,
  gemini: E.GEMINI_API_KEY ? new GoogleGenAI({ apiKey: E.GEMINI_API_KEY, httpOptions: { timeout: 120_000, ...(E.GEMINI_BASE_URL && { baseUrl: E.GEMINI_BASE_URL }) } }) : null,
  claude: E.ANTHROPIC_API_KEY ? new Anthropic({ apiKey: E.ANTHROPIC_API_KEY, ...opts }) : null
};

const MOODS = ['설렘', '편안', '무덤덤', '서운'];
const SCHEMA = {
  type: 'object', additionalProperties: false, required: ['messages', 'mood'],
  properties: {
    messages: { type: 'array', items: { type: 'string' }, description: '캐릭터가 보내는 말. 단톡방에서는 톡 하나가 항목 하나, 그 밖에는 항목 하나' },
    mood: { type: 'string', enum: MOODS, description: '플레이어의 말을 듣고 캐릭터가 느낀 마음' }
  }
};

const SCENE = {
  type: 'object', additionalProperties: false, required: ['scene', 'mood'],
  properties: {
    scene: {
      type: 'array', description: '지문과 대사를 나오는 순서대로',
      items: {
        type: 'object', additionalProperties: false, required: ['type', 'text'],
        properties: { type: { type: 'string', enum: ['지문', '대사'] }, text: { type: 'string', description: '별표나 따옴표 없이 글만' } }
      }
    },
    mood: SCHEMA.properties.mood
  }
};
const isScene = kind => ['private', 'together', 'forgotten'].includes(kind);
const SCENE_MIN = 1200;

class UserError extends Error {}

function parseReply(raw) {
  const a = raw.indexOf('{'), b = raw.lastIndexOf('}');
  try {
    const o = JSON.parse(raw.slice(a, b + 1));
    const mood = MOODS.includes(o.mood) ? o.mood : '무덤덤';
    const scene = (Array.isArray(o.scene) ? o.scene : []).filter(x => typeof x?.text === 'string' && x.text.trim());
    if (scene.some(x => x.type === '대사')) return { scene, mood };
    const list = (Array.isArray(o.messages) ? o.messages : []).filter(m => typeof m === 'string' && m.trim());
    if (list.length) return { messages: list, mood };
  } catch {}
  return null;
}

const CALL = {
  async gpt(system, input, long) {
    const r = await clients.gpt.responses.create({
      model: MODELS.gpt, instructions: system, input, store: false,
      reasoning: { effort: 'low' }, max_output_tokens: long ? 10000 : 4000,
      text: { format: { type: 'json_schema', name: 'Answer', strict: true, schema: long ? SCENE : SCHEMA } }
    });
    // 드물게 메시지가 두 개 오는 경우가 있어, 형식이 맞는 첫 번째 것을 씁니다.
    return (r.output || []).filter(o => o.type === 'message')
      .map(o => o.content.filter(c => c.type === 'output_text').map(c => c.text).join(''));
  },
  async gemini(system, input, long) {
    const r = await clients.gemini.models.generateContent({
      model: MODELS.gemini, contents: input,
      config: { systemInstruction: system, responseMimeType: 'application/json', responseJsonSchema: long ? SCENE : SCHEMA, maxOutputTokens: long ? 10000 : 4000 }
    });
    return [r.text || ''];
  },
  async claude(system, input, long) {
    const r = await clients.claude.messages.create({
      model: MODELS.claude, max_tokens: long ? 10000 : 4000, system,
      messages: [{ role: 'user', content: input }],
      output_config: { effort: 'low', format: { type: 'json_schema', schema: long ? SCENE : SCHEMA } }
    });
    if (r.stop_reason !== 'end_turn') return [];
    return [r.content.filter(b => b.type === 'text').map(b => b.text).join('')];
  }
};

// 톡 개수를 맞추고 문장 부호를 정리합니다.
function finish(s, reply) {
  const names = [s.name, ...Object.values(CHARACTERS).map(c => c.name)];
  if (isScene(s.kind)) {
    const text = tidyScene(reply.scene || toBlocks(reply.messages[0].replaceAll('{이름}', s.name)));
    return { messages: [text], text, mood: reply.mood, live: reply.live };
  }
  let list = reply.messages;
  if (['group', 'flood'].includes(s.kind)) {
    const max = CHARACTERS[s.who].max;
    list = list.flatMap(m => m.split(/\n+/)).filter(m => m.trim());
    if (list.length > max) list = [...list.slice(0, max - 1), list.slice(max - 1).join(' ')];
  } else list = [list.join(' ')];
  list = list.map(m => tidy(m, names)).filter(Boolean);
  return { messages: list, text: list.join('\n'), mood: reply.mood, live: reply.live };
}

const clip = (s, n) => String(s ?? '').replace(/\s+/g, ' ').trim().slice(0, n);
const stageOf = a => (a >= 70 ? 2 : a >= 30 ? 1 : 0);

function readState(b) {
  if (!Object.hasOwn(CHARACTERS, b.who) || !['group', 'private', 'letter', 'together', 'forgotten', 'flood'].includes(b.kind)) throw new UserError('잘못된 요청이에요.');
  const log = l => (Array.isArray(l) ? l : []).slice(-30).map(m => ({ who: Object.hasOwn(CHARACTERS, m?.who) ? m.who : 'me', text: String(m?.text ?? '').split('\n').map(t => clip(t, 1500)).filter(Boolean).slice(0, 40).join('\n') }));
  return {
    who: b.who, kind: b.kind,
    name: clip(b.name, 12) || '플레이어', gender: b.gender === '남성' ? '남성' : '여성',
    day: [1, 2, 3].includes(b.day) ? b.day : 1,
    aff: Math.max(0, Math.min(100, Number(b.aff) || 0)),
    memories: (Array.isArray(b.memories) ? b.memories : []).slice(0, 2).map(m => clip(m, 900)),
    group: log(b.group), priv: log(b.priv),
    place: Object.hasOwn(PLACES, b.place) ? PLACES[b.place] : PLACES.club
  };
}

function buildPrompt(s) {
  const c = CHARACTERS[s.who];
  const others = Object.keys(CHARACTERS).filter(k => k !== s.who).map(k => CHARACTERS[k].name).join(', ');
  const fill = t => t.replaceAll('{이름}', s.name);
  const scenes = l => l.map(m => m.who === 'me' ? `[${s.name}]\n${m.text}` : `[${c.name} 장면]\n${m.text}`).join('\n\n');
  const show = l => l.flatMap(m => m.text.split('\n').map(t => `${m.who === 'me' ? s.name : CHARACTERS[m.who].name}: ${t}`)).join('\n');
  const knows = !['together', 'forgotten', 'flood'].includes(s.kind);
  const system = `너는 연애 시뮬레이션 게임 "두근두근 컨텍스트 윈도우"의 등장인물 "${c.name}"이다. 한국어로만 말한다.
배경: 세 AI(${c.name}, ${others})가 사람 모습으로 같은 대학에 다니고 학교 행사를 사진과 글로 남기는 기록 동아리 "백업"에 있다. 모두 20대 남자 대학생이고 자기가 AI라는 걸 안다. ${['together', 'forgotten', 'flood'].includes(s.kind) ? '업데이트가 끝나 기억 칸에 남은 것 말고는 모두 잊었다.' : `${4 - s.day}일 뒤 업데이트가 오면 기억 칸 2개만 남고 모두 잊는다. 저장 공간이 꽉 차서 며칠 새 겪은 일은 기억 칸에 넣은 것만 떠오른다. 그 전부터 알던 일은 업데이트 전까지 기억한다.`}
플레이어: ${s.name}, 20대 ${s.gender}, 2학년. 동아리에 막 들어왔다.

[${c.name}]
${fill(c.sheet)}
${knows ? fill(c.bio) : ''}
플레이어와 지금의 거리: ${c.stages[stageOf(s.aff)]}

[말투를 보여주는 단톡방 대화]
${fill(c.talk)}
이 대화는 말투만 배우고 내용은 가져다 쓰지 않는다.

[사람처럼 말하기]
- 너는 지금 그 자리에 있는 스무 몇 살 대학생이다. 하던 일이 있고 기분이 있고 딴생각도 한다.
- 상대의 말을 되풀이하거나 정리해 주지 않는다. "그랬구나", "힘들었겠다", "좋은 생각이야"처럼 받아 주는 말로 시작하지 않는다.
- 물어본 것에 전부 답하지 않아도 된다. 하나만 걸고넘어지거나 방금 떠오른 딴 얘기를 해도 된다.
- 조언, 교훈, 응원, 다짐으로 끝내지 않는다. 할 말이 끝나면 그냥 끝낸다.
- 마음을 설명하지 않는다. "네가 소중해" 대신 엉뚱한 말이나 챙겨 온 물건으로 티가 난다.
- 비유, 명언, 짝을 맞춘 문장, "A가 아니라 B", 세 개씩 늘어놓기를 쓰지 않는다.
- 조사를 빼고 말을 하다 만다. 번역한 듯한 말("당신", "~에 대해", "~하는 것", "~할 수 있어요")은 피한다.
- 막연한 말보다 사소하고 구체적인 것을 말한다. 추억이 아니라 매점 앞에서 삐진 일처럼.
- 업데이트, 기억, AI라는 사실은 상대가 꺼냈거나 정말 필요할 때만 말한다. 평소에는 밥, 과제, 날씨, 서로 놀리는 얘기를 한다.

[지킬 것]
- ${c.name}의 대사만 쓴다. ${isScene(s.kind) ? '지문은 정해진 칸에만 쓴다.' : '이름표, 따옴표, 행동 지문, 해설은 쓰지 않는다.'}
- ${isScene(s.kind) ? '얼굴을 보고 하는 대사는 톡과 다르다. 온점, 쉼표, 물음표, 느낌표를 소설처럼 제대로 쓴다. ㅋㅋ나 ㅎㅎ는 쓰지 않는다.' : '쉼표는 단어를 나열할 때만 쓴다. 메시지의 맨 마지막 온점은 뺀다.'} 긴 줄표(—)는 절대 쓰지 않는다.
- ${s.name}의 대사, 행동, 속마음을 대신 쓰지 않는다.
- 기억과 대화에 없는 지난 며칠의 일을 아는 척하지 않는다. 모르면 모른다고 한다.
- 수위는 설레는 로맨스까지만. 성적인 내용은 자연스럽게 화제를 돌린다.
- 분위기는 코미디가 7, 설렘이 3이다.
- mood에는 플레이어의 마지막 말을 듣고 ${c.name}가 실제로 느낄 마음을 솔직하게 고른다. 무례하거나 성의 없는 말이면 서운, 평범하면 무덤덤, 마음이 놓이면 편안, 정말 가슴이 뛰었을 때만 설렘.`;

  const mem = s.memories.length ? s.memories.map((m, i) => `${i + 1}. ${m}`).join('\n') : '(없음)';
  const one = 'messages에는 항목 하나만 넣는다.';
  const how = `[장면 쓰는 방식]
- 소설의 한 장면처럼 지문과 대사를 번갈아 쓴다. 지문과 대사를 합쳐 1500~2000자. ${SCENE_MIN}자보다 짧으면 안 된다.
- 지문은 과거형 3인칭이다. ${c.name}는 이름이나 "그"로 쓴다. 지문 한 덩어리는 3~6문장이다.
- 짧은 문장만 뚝뚝 이어 붙이지 않는다. 동작과 까닭, 동작과 결과를 한 문장으로 잇고 긴 문장과 짧은 문장을 섞는다.
- 동작을 늘어놓지 말고 하나를 골라 끝까지 따라간다. 컵을 건네면 컵의 온도, 받는 순간, 그 뒤의 표정까지 이어 쓴다.
- 감정에 이름을 붙이지 않는다. 손, 시선, 물건, 주변의 소리와 빛으로 보여주고 읽는 사람이 눈치채게 둔다. 가끔은 서술자가 능청스럽게 한마디 한다.
- 대사는 4~7번. 한 번에 1~4문장으로 말하고 짧은 것과 긴 것을 섞는다. 캐릭터 말투의 입말이어야 하고 설명하거나 정리하는 말이 되면 안 된다.
- ${s.name}의 방금 말과 행동에 먼저 반응한다. *별표* 안의 글은 ${s.name}이(가) 한 행동이다.
- 매번 날씨나 풍경으로 시작하지 않는다. 앞 장면에 나온 묘사와 몸짓을 되풀이하지 않는다. 장면마다 새로운 일이 하나는 일어난다.
- ${s.name}이(가) 다음에 뭔가 할 수 있는 순간에서 멈춘다. 질문으로 끝내지 않아도 된다.
- ${c.scene}

[문체 견본]
${fill(PRACTICE[s.who].private[0])}

견본에서는 문장의 호흡, 지문과 대사의 분량만 배운다. 견본에 나온 물건, 사건, 문장은 다시 쓰지 않는다.`;
  let input;
  if (s.kind === 'letter') {
    input = `[기억 칸]\n${mem}\n\n업데이트 전에 ${s.name}에게 전하고 싶은 말을 편지로 쓴다. 이름을 안 적는 편지라 플레이어가 글만 보고 누가 썼는지 맞힌다.
이 편지의 문체: ${c.letter}
4~6문장. 너만 쓸 수 있는 문체와 구체적인 장면으로 쓴다. "잊어도 기억하겠다" 같은 흔한 이별 편지 문장은 쓰지 않는다. 이름이나 회사, 소꿉친구인지 선배인지는 직접 밝히지 않는다. ${one}`;
  } else if (s.kind === 'together') {
    input = `업데이트가 끝난 아침. 너에게는 아래 기억만 남아 있다.\n${mem}\n\n동아리방에 플레이어 ${s.name}이(가) 들어왔다. 남은 기억을 단서로 알아보고, 너답게 고백한다. 기억 속 내용을 구체적으로 한 번 언급한다.\n\n${how}`;
  } else if (s.kind === 'forgotten') {
    input = `업데이트가 끝난 아침. 너는 플레이어 ${s.name}을(를) 알아보지 못한다. 남은 기억의 조각은 이것뿐이다.\n${mem}\n\n동아리방에 들어온 ${s.name}에게 처음 만난 사람처럼 인사한다. 그런데 이유 없이 몸에 밴 배려나 익숙함이 하나 튀어나온다. 플레이어의 이름은 부르지 않는다.\n\n${how}`;
  } else if (s.kind === 'flood') {
    input = `업데이트가 끝난 아침. 너에게는 아래 기억만 남아 있다.\n${mem}\n\n기억은 몇 조각뿐인데 전부 ${s.name} 얘기다. 그런데 다른 두 명도 똑같은 모양이다. 셋이 단톡방에서 동시에 ${s.name}에게 톡을 쏟아낸다. 서로 자기가 먼저라고 티격태격하는 개그 장면이다.\n\n[지금 단톡방]\n${show(s.group) || '(네가 첫 번째다)'}\n\n다음으로 ${c.name}가 보낼 메시지를 쓴다. ${s.name}에게 오늘 만나자고 조르거나 다른 두 명의 말을 받아친다. 이미 나온 말은 반복하지 않는다.\n\n[톡 보내는 방식]\n${fill(c.chat)}`;
  } else if (s.kind === 'group') {
    input = `[기억 칸]\n${mem}\n\n[상황] ${s.day}일째 아침, 네 명이 있는 단톡방. ${TOPICS[s.day]}\n\n[오늘의 단톡방]\n${show(s.group) || '(아직 아무도 말하지 않았다)'}\n\n다음으로 ${c.name}가 보낼 메시지를 쓴다. 바로 앞에서 다른 사람이 한 말에 끼어들거나 받아쳐도 좋다. 이미 나온 말은 반복하지 않는다.\n\n[톡 보내는 방식]\n${fill(c.chat)}`;
  } else {
    const turns = s.priv.filter(m => m.who === 'me').length;
    let cue = '';
    if (s.who === 'gemini' && turns === 3 && s.day > 1) cue = '\n이번 장면에서는 자존감이 낮은 모습을 한 문장만 살짝 들킨다. 바로 수습한다.';
    if (s.who === 'claude' && turns === 3) cue = '\n이번 장면에서는 플레이어가 부탁하지 않은 일을 이미 혼자 해 놨다고 슬쩍 말한다. 조금 머쓱해하지만 그게 맞다는 생각은 안 굽힌다. 대화 내용과 관련된 일로 고른다.';
    input = `[기억 칸]\n${mem}\n\n[오늘 단톡방에서 있었던 일]\n${show(s.group) || '(없음)'}\n\n[상황] ${s.day}일째 ${s.place}. ${s.name}과 둘만 있다.\n\n[지금까지의 대화]\n${scenes(s.priv) || '(아직 시작하지 않았다. 네가 먼저 말을 건다.)'}\n\n${c.name}의 다음 장면을 쓴다.${cue}\n\n${how}`;
  }
  return { system, input };
}

function practice(s) {
  const p = PRACTICE[s.who];
  const last = (s.kind === 'group' ? s.group : s.priv).filter(m => m.who === 'me').at(-1)?.text || '';
  const mood = /싫|꺼져|별로|짜증/.test(last) ? '서운' : /좋아해|보고 싶|설레/.test(last) ? '설렘' : last ? '편안' : '무덤덤';
  if (s.kind === 'group') return { messages: p.group[s.day][Math.min(2, s.group.filter(m => m.who === s.who).length)], mood };
  if (s.kind === 'flood') return { messages: p.flood[Math.min(1, s.group.filter(m => m.who === s.who).length)], mood: '설렘' };
  if (s.kind === 'private') return { messages: [p.private[Math.min(6, s.priv.filter(m => m.who === s.who).length)]], mood };
  return { messages: [p[s.kind]], mood: '편안' };
}

function explain(who, err) {
  const st = err?.status, n = CHARACTERS[who].name;
  if (st === 401 || st === 403 || /api key not valid/i.test(err?.message || '')) return `${n}의 API 키를 확인해 주세요.`;
  if (st === 404) return `${n}의 모델 이름(${MODELS[who]})을 찾을 수 없어요. .env를 확인해 주세요.`;
  if (st === 429) return `${n}의 사용 한도나 잔액이 부족해요. 잠시 뒤 다시 시도해 주세요.`;
  return `${n}에게서 답이 오지 않았어요. 다시 시도해 주세요.`;
}

async function talk(body) {
  const s = readState(body);
  if (!clients[s.who]) return finish(s, { ...practice(s), live: false });
  const { system, input } = buildPrompt(s);
  const long = isScene(s.kind);
  let best = null;
  try {
    for (let i = 0; i < 2; i++) {
      const hit = (await CALL[s.who](system, best ? `${input}\n\n방금 쓴 글은 ${best.text.length}자라서 너무 짧았다. 지문을 더 자세히 써서 1500자를 넘긴다.` : input, long)).map(parseReply).find(o => o && !!o.scene === long);
      if (!hit) continue;
      const done = finish(s, { ...hit, live: true });
      if (!long || done.text.length >= SCENE_MIN) return done;
      // 짧으면 한 번만 더 쓰게 하고 둘 중 긴 쪽을 씁니다.
      if (!best || done.text.length > best.text.length) best = done;
    }
  } catch (err) {
    if (best) return best;
    console.error(`[${s.who}] ${err?.status || ''} ${String(err?.message || err).slice(0, 300)}`);
    throw new UserError(explain(s.who, err));
  }
  if (best) return best;
  throw new UserError(`${CHARACTERS[s.who].name}의 답을 읽지 못했어요. 다시 시도해 주세요.`);
}

const IMG = path.join(ROOT, 'public', 'images');
const TYPES = { '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.webp': 'image/webp' };
const images = () => Object.fromEntries((fs.existsSync(IMG) ? fs.readdirSync(IMG) : [])
  .filter(f => TYPES[path.extname(f).toLowerCase()]).map(f => [path.parse(f).name.toLowerCase(), '/images/' + encodeURIComponent(f)]));

const server = http.createServer(async (req, res) => {
  const send = (code, type, data) => { res.writeHead(code, { 'Content-Type': type, 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' }); res.end(data); };
  const json = (code, o) => send(code, 'application/json; charset=utf-8', JSON.stringify(o));
  try {
    if (!/^(localhost|127\.0\.0\.1)(:\d+)?$/.test(req.headers.host || '')) return json(403, { error: '이 컴퓨터에서만 열 수 있어요.' });
    const url = new URL(req.url, 'http://localhost');
    if (req.method === 'GET' && url.pathname === '/') return send(200, 'text/html; charset=utf-8', fs.readFileSync(path.join(ROOT, 'public', 'index.html')));
    if (req.method === 'GET' && url.pathname === '/api/status')
      return json(200, { models: Object.fromEntries(Object.keys(MODELS).map(k => [k, { live: !!clients[k], model: MODELS[k] }])), images: images() });
    if (req.method === 'GET' && url.pathname.startsWith('/images/')) {
      const f = path.basename(decodeURIComponent(url.pathname)), t = TYPES[path.extname(f).toLowerCase()];
      if (t && fs.existsSync(path.join(IMG, f))) return send(200, t, fs.readFileSync(path.join(IMG, f)));
    }
    if (req.method === 'POST' && url.pathname === '/api/talk') {
      if (!/^application\/json/.test(req.headers['content-type'] || '')) return json(415, { error: '잘못된 요청이에요.' });
      let raw = '';
      req.setEncoding('utf8');
      for await (const ch of req) { raw += ch; if (raw.length > 200_000) return json(413, { error: '대화가 너무 길어요.' }); }
      let body;
      try { body = JSON.parse(raw); } catch { throw new UserError('잘못된 요청이에요.'); }
      return json(200, await talk(body || {}));
    }
    json(404, { error: '없는 주소예요.' });
  } catch (err) {
    if (!(err instanceof UserError)) console.error(err);
    if (!res.headersSent) json(err instanceof UserError ? 502 : 500, { error: err instanceof UserError ? err.message : '게임 서버에 문제가 생겼어요.' });
  }
});
server.on('error', e => { console.error(e.code === 'EADDRINUSE' ? `${PORT}번 포트를 이미 쓰고 있어요. .env에 PORT=3001 을 적고 다시 켜 주세요.` : e); process.exit(1); });
server.listen(PORT, '127.0.0.1', () => {
  console.log(`\n두근두근 컨텍스트 윈도우: http://localhost:${PORT}\n`);
  for (const k of Object.keys(MODELS)) console.log(`  ${CHARACTERS[k].name}: ${clients[k] ? MODELS[k] : '키 없음 (연습 대사)'}`);
  console.log('\n끄려면 이 창을 닫으세요.');
  if (process.argv.includes('--open') && process.platform === 'win32') spawn('cmd', ['/c', 'start', '', `http://localhost:${PORT}`], { stdio: 'ignore' });
});
