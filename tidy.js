// 모델이 규칙을 어겨도 문장 부호를 마지막에 한 번 더 정리합니다.
const PAUSE = /(?:고|서|면|데|니까|지만|며|거나|요|죠|다|네|어|아|야|음|응|니|은|는|씨|님|선배|글쎄|그럼|일단|사실|오늘|지금|혹시|진짜|그냥|참)$/;

export function tidy(raw, names = []) {
  let t = raw.replace(/\s*[—―–]+\s*/g, ' ').replace(/[ \t]+/g, ' ').trim();
  // 쉼표: 나열(커피, 빵, 우유)과 숫자(1,000)는 두고 숨 쉬는 쉼표만 지움
  t = t.split(/(?<=[.!?…\n])\s+/).map(line => {
    const parts = line.split(/,(?!\d)\s*/);
    if (parts.length < 2) return line;
    const list = parts.length > 2 && parts.slice(1, -1).every(p => !/\s/.test(p.trim()) && !PAUSE.test(p.trim()));
    return parts.reduce((acc, p) => {
      const word = acc.split(/\s+/).at(-1).replace(/["'.…]/g, '');
      return acc + (!list && (PAUSE.test(word) || names.includes(word) || !p) ? ' ' : ', ') + p;
    }).trim();
  }).join(' ');
  // 맨 마지막 온점 하나만 지움 (말줄임표 ...은 그대로)
  return t.replace(/(?<![.…])\.(["'”’)]?)$/, '$1').trim();
}

// 둘만의 시간 장면: 지문은 *별표*로 감쌉니다. 대사는 톡과 달리 문장 부호를 살리고, 끝에 부호가 없으면 온점을 붙입니다.
const dash = t => t.replace(/\s*[—―–]+\s*/g, ' ');
const end = t => /[가-힣]$/.test(t) ? t + '.' : t;
export function tidyScene(blocks) {
  return blocks.flatMap(b => String(b.text).split(/\n+/).map(t => {
    const x = dash(t.replace(/\*/g, '')).trim();
    if (!x) return '';
    return b.type === '지문' ? `*${end(x)}*` : end(x.replace(/^["“](.*)["”]$/, '$1'));
  })).filter(Boolean).join('\n\n');
}
// 연습 대사처럼 이미 합쳐진 장면
export const toBlocks = text => text.split(/\n+/).filter(Boolean).map(t => ({ type: /^\*.*\*$/.test(t) ? '지문' : '대사', text: t }));
