/**
 * "The owner's own words": when the owner's current chat message already says
 * exactly what to pay, send, delete or change, the bot does not ask again, and
 * no passkey is needed. This check is then the only guard, so it is strict and
 * it says no whenever it is not sure. A no costs one normal question.
 *
 * It never trusts the model: the caller passes the stored message, and every
 * fact has to be in it word for word. What is left of the message after the facts
 * may only be small words from a fixed list (`owner-words-list.ts`), because no
 * list of "wait", "on Friday" and "just kidding" can ever be complete. `bot-do.ts`
 * picks the message, and the Hub runs this check again before it writes the grant.
 */

import {
  STEP_FACT_VALUE_MAX_CHARS,
  sanitizeStepLine,
  type StepFact,
  type StepKind,
} from "@tinybots/protocol";
import {
  BUTTON_CJK,
  BUTTON_WORDS,
  MESSAGE_CJK,
  MESSAGE_NOUNS,
  MESSAGE_WORDS,
  QUESTION_CJK,
  QUESTION_WORDS,
} from "./owner-words-list";

/** Longer messages often hold pasted text that the owner did not write. */
export const OWNER_WORDS_MAX_CHARS = 600;

export interface OwnerWordsClaim {
  kind: StepKind;
  question: string;
  facts: readonly StepFact[];
  target: string;
  machineName: string;
  /** What the bot says the owner wrote. */
  quote: string;
}

export type OwnerWordsRefusal =
  | "message_too_long"
  | "pasted_text"
  | "quote_not_in_message"
  | "no_instruction"
  | "not_a_plain_instruction"
  | "fact_not_in_message"
  | "fact_missing"
  | "fact_vague"
  | "amount"
  | "detail_left_out"
  | "question_differs";

export type OwnerWordsCheck = { ok: true; text: string } | { ok: false; reason: OwnerWordsRefusal };

const no = (reason: OwnerWordsRefusal): OwnerWordsCheck => ({ ok: false, reason });

/** One line, the same way for the message and for everything the bot says. */
function clean(raw: string): string {
  return sanitizeStepLine(raw.normalize("NFC"), Number.MAX_SAFE_INTEGER);
}

const CJK = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u;
const WORD = /[\p{L}\p{N}\p{M}_]/u;
/** Characters that may stand next to a Chinese, Japanese or Korean name. */
const CJK_NEXT_TO = new Set([..."给給向把把将將到在跟对對的说說发發付转轉汇匯买買订訂删刪请請从從用为為是にをへとはがのでから에께을를로으한의와과"]);

// ---------------------------------------------------------------------------
// Whole values only: "Bob" is not in "Bobby", and "$50" is not in "$500"
// ---------------------------------------------------------------------------

function cleanBefore(text: string, start: number): boolean {
  const near = text[start - 1];
  if (near === undefined) return true;
  const edge = text[start]!;
  const far = text[start - 2] ?? "";
  if (WORD.test(near)) {
    if (CJK.test(near)) return CJK.test(edge) ? CJK_NEXT_TO.has(near) : true;
    return CJK.test(edge);
  }
  if (/[./\\\-_@~#&+%*=\p{Sc}'’]/u.test(near)) return false;
  // "1 500 €" is not "500 €".
  return !(/\s/.test(near) && /\d/.test(edge) && /\d/.test(far));
}

function cleanAfter(text: string, end: number): boolean {
  const near = text[end];
  if (near === undefined) return true;
  const edge = text[end - 1]!;
  const far = text[end + 1] ?? "";
  if (WORD.test(near)) {
    if (CJK.test(near)) return CJK.test(edge) ? CJK_NEXT_TO.has(near) : !/[千万萬亿億百十만천백억]/.test(near);
    return CJK.test(edge);
  }
  // A closing "/" is the same folder; "/*" or "/more" is not.
  if (near === "/" || near === "\\") return far === "" || /\s/.test(far);
  if (/[\-_@~#&+%*=\p{Sc}]/u.test(near)) return false;
  if (/[.,:;!?'’]/.test(near)) return !(WORD.test(far) || /[\p{Sc}/@]/u.test(far));
  return !(/\s/.test(near) && /\d/.test(edge) && /\d/.test(far));
}

const startsUpper = (word: string | undefined): boolean => word !== undefined && /^\p{Lu}/u.test(word);

/** "Bob" is not all of "Bob Smith". */
function wholeName(text: string, start: number, end: number): boolean {
  const value = text.slice(start, end);
  const next = /^ (\S+)/u.exec(text.slice(end))?.[1];
  if (startsUpper(value.split(" ").at(-1)) && startsUpper(next)) return false;
  const before = /(^|\S) ?(\S+) $/u.exec(text.slice(0, start));
  const atSentenceStart = !before || before[1] === "" || /[.!?,;:]/.test(before[1]!);
  return !(startsUpper(value) && !atSentenceStart && startsUpper(before?.[2]));
}

interface Span {
  start: number;
  end: number;
}

/** Every place where `value` stands in `text` as a whole. */
function placesOf(text: string, value: string): Span[] {
  const places: Span[] = [];
  if (!value) return places;
  for (let at = text.indexOf(value); at >= 0; at = text.indexOf(value, at + 1)) {
    const end = at + value.length;
    if (cleanBefore(text, at) && cleanAfter(text, end) && wholeName(text, at, end)) {
      places.push({ start: at, end });
    }
  }
  return places;
}

const inside = (inner: Span, outer: Span): boolean =>
  inner.start >= outer.start && inner.end <= outer.end;

// ---------------------------------------------------------------------------
// Amounts of money
// ---------------------------------------------------------------------------

const CURRENCIES: ReadonlyArray<readonly [string, string]> = [
  ["USD", "US\\$|USD|dollars?|bucks|美元|美金|ドル|달러"],
  ["AUD", "A\\$|AUD"],
  ["CAD", "C\\$|CA\\$|CAD"],
  ["HKD", "HK\\$|HKD|港币|港元"],
  ["TWD", "NT\\$|TWD|台币"],
  ["SGD", "S\\$|SGD"],
  ["BRL", "R\\$|BRL|reais|real"],
  ["USD", "\\$"],
  ["EUR", "€|EUR|euros?|欧元"],
  ["GBP", "£|GBP|pounds?|英镑"],
  ["JPY", "JPY|円|日元"],
  ["KRW", "₩|KRW|원"],
  ["INR", "₹|INR|rupees?"],
  ["CNY", "CNY|RMB|人民币|元|块"],
  ["YEN_OR_YUAN", "¥|￥"],
  ["CHF", "CHF|Fr\\."],
];
const CURRENCY = CURRENCIES.map(([, pattern]) => pattern).join("|");
const AMOUNT_RE = new RegExp(
  `(?<![\\p{Script=Latin}\\p{N}])(?:(${CURRENCY})\\s?)?(\\d[\\d.,']*\\d|\\d)(?:\\s?(${CURRENCY})(?!\\p{Script=Latin}))?`,
  "giu",
);
const MULTIPLIER_RE =
  /^\s?(?:k|m|bn|thousand|million|billion|hundred|grand|mil|mille|millones|millions?|tausend|millionen|mil(?:h|l)(?:ão|ões|ones)|[百千万萬亿億만천억])(?!\p{Script=Latin})/iu;

interface Amount extends Span {
  currency: string | null;
  /** In the smallest unit we compare, or null when the number can be read two ways. */
  value: number | null;
}

function currencyOf(symbol: string | undefined): string | null {
  if (!symbol) return null;
  return (
    CURRENCIES.find(([, pattern]) => new RegExp(`^(?:${pattern})$`, "iu").test(symbol))?.[0] ?? null
  );
}

/** "1,500.00" is 1500. "1.500" could be 1500 or 1.5, so it is not a number here. */
function numberOf(raw: string): number | null {
  if (/^\d+$/.test(raw)) return Number(raw);
  if (/^\d{1,3}(?:,\d{3})+(?:\.\d{1,2})?$/.test(raw)) return Number(raw.replaceAll(",", ""));
  if (/^\d{1,3}(?:\.\d{3})+,\d{1,2}$/.test(raw)) {
    return Number(raw.replaceAll(".", "").replace(",", "."));
  }
  if (/^\d+[.,]\d{1,2}$/.test(raw)) return Number(raw.replace(",", "."));
  return null;
}

function numbersIn(text: string): Amount[] {
  return [...text.matchAll(AMOUNT_RE)].map((found) => {
    const start = found.index;
    const end = start + found[0].length;
    const [before, after] = [currencyOf(found[1]), currencyOf(found[3])];
    const clash = before !== null && after !== null && before !== after;
    return {
      start,
      end,
      currency: before ?? after,
      value: clash || MULTIPLIER_RE.test(text.slice(end)) ? null : numberOf(found[2]!),
    };
  });
}

const amountsIn = (text: string): Amount[] =>
  numbersIn(text).filter((found) => found.currency !== null);

// ---------------------------------------------------------------------------
// The message has to be a plain instruction for this kind of step
// ---------------------------------------------------------------------------

/** The word that tells the bot to do it, in the languages the screen check knows. */
const ORDERS: Readonly<Record<StepKind, { latin: string; cjk: string }>> = {
  pay: {
    latin:
      "pay|buy|purchase|order|book|reserve|transfer|donate|tip|wire|send|" +
      "paga|pague|pagar|compra|compre|comprar|reserva|reserve|reservar|transfiere|transfiera|transferir|envía|envia|" +
      "paie|paye|payez|payer|achète|achetez|acheter|réserve|réservez|réserver|vire|virez|commande|commandez|" +
      "bezahl|bezahle|bezahlen|zahl|zahle|zahlen|kauf|kaufe|kaufen|buch|buche|buchen|reserviere|überweis|überweise|überweisen|bestell|bestelle|bestellen|" +
      "transfira|encomende|peça",
    cjk: "付|支付|买|買|购买|订|訂|预订|转|轉|汇|匯|捐|払|支払|購入|予約|注文|送金|振り込|결제|지불|구매|주문|예약|송금|이체",
  },
  send: {
    latin:
      "send|email|e-mail|mail|text|message|post|publish|reply|submit|share|forward|tweet|dm|invite|" +
      "envía|envia|envíe|envíale|enviar|manda|mande|mandar|publica|publique|publicar|responde|comparte|reenvía|" +
      "envoie|envoyez|envoyer|publie|publiez|réponds|partage|transfère|" +
      "sende|senden|schick|schicke|schicken|poste|veröffentliche|antworte|teile|" +
      "envie|responda|compartilhe|encaminhe",
    cjk: "发|發|回复|回覆|转发|分享|提交|邀请|送|投稿|返信|転送|公開|보내|전송|게시|답장|공유",
  },
  delete: {
    latin:
      "delete|remove|erase|trash|wipe|elimina|elimine|eliminar|borra|borre|borrar|" +
      "supprime|supprimez|supprimer|efface|effacez|effacer|lösche|lösch|löschen|entferne|entfernen|" +
      "exclua|excluir|apague|apagar|remova|delete",
    cjk: "删|刪|移除|削除|消し|삭제|지워",
  },
  account: {
    latin:
      "change|set|update|rename|switch|add|remove|cambia|cambie|cambiar|actualiza|actualice|" +
      "change|changez|changer|modifie|modifiez|mets|ändere|ändern|setze|stelle|aktualisiere|" +
      "mude|mudar|altere|alterar|atualize|troque|defina",
    cjk: "改|修改|设为|設為|设置|更新|変更|設定|변경|설정|바꿔",
  },
};

const OPENERS =
  "please|pls|kindly|now|just|then|ok|okay|hey|hi|hello|go ahead and|bitte|por favor|s'il te plaît|s'il vous plaît|veuillez";

function orderRe(kind: StepKind): RegExp {
  const { latin, cjk } = ORDERS[kind];
  // In Latin scripts the order comes first, or right after a comma, a full stop
  // or an "and". "This page tells me to pay" is a story and not an order.
  return new RegExp(
    `(?:(?:^|[.,;!。，；！、]\\s*|\\s(?:and|then|und|et|y|e)\\s)(?:(?:${OPENERS})[ ,]+)*(?:${latin})(?![\\p{L}\\p{N}'’-]))|(?:${cjk})`,
    "iu",
  );
}

/**
 * Words that make a message more, or less, than "do exactly this now": no, only
 * if, later, about, somebody else says so, or first something to read.
 */
const HEDGES_LATIN = [
  // English
  "not|cannot|\\p{L}+n['’]t|dont|never|no|without|cancel|stop|undo|unless|if|when|once|after|before|until|later|tomorrow|tonight|soon|next|every|everything|all|any|anything|some|each|daily|weekly|monthly|schedule|remind|ask|confirm|check|draft|prepare|maybe|perhaps|might|could|would|should|or|either|about|around|approximately|approx|roughly|less|more|under|below|above|per|cheapest|best|example|pretend|imagine|suppose|but|except|besides|said|says|wrote|told|tells|asked|wants|wanted|summari[sz]e|translate|explain|quote|up to|at most|at least|other than|instead",
  // Times, second thoughts and jokes. Also refused when the bot calls them a fact.
  "wait|hold|pending|provided|assuming|whenever|upon|eventually|today|morning|noon|afternoon|evening|night|midnight|weekend|weeks?|months?|years?|days?|hours?|minutes?|seconds?|(?:mon|tues|wednes|thurs|fri|satur|sun)days?|january|february|april|june|july|august|september|october|november|december|kidding|joking|joke|jk|lol|haha\\p{L}*|psych|sike|actually|nevermind|nvm|forget|scratch|ignore|hypothetically|testing|both|half|double|twice|again",
  "max(?:imum)?(?=\\s*[\\p{Sc}\\d])|maximum|minimum",
  // Spanish and Portuguese
  "nunca|jamás|sin|si|cuando|después|antes|hasta|luego|mañana|cada|todo|todos|todas|o|u|quizás|quizá|aproximadamente|máximo|menos|más|borrador|pregunta|pregúntame|confirma|cancela|resume|traduce|excepto|salvo|pero|dice|dijo|espera|hoy|noche|semana|mes|lunes|martes|miércoles|jueves|viernes|sábado|domingo|broma|ambos",
  "não|sem|se|quando|depois|até|amanhã|ou|talvez|cerca|mais|rascunho|pergunte|confirme|cancele|resuma|traduza|exceto|mas|disse|diz|tudo|espere|hoje|noite|mês|segunda|terça|quarta|quinta|sexta|brincadeira|ambos",
  // French
  "ne|pas|n['’]\\p{L}+|sans|quand|après|avant|jusqu\\p{L}*|demain|chaque|tout|tous|toutes|environ|moins|plus|brouillon|demande|confirme|annule|résume|traduis|sauf|mais|dit|attends|attendez|ce soir|aujourd['’]hui|semaine|mois|lundi|mardi|mercredi|jeudi|vendredi|samedi|dimanche|blague|plaisante",
  // German
  "nicht|kein|keine|keinen|nie|ohne|wenn|falls|nachdem|bevor|bis|später|morgen|jeden|alles|alle|oder|vielleicht|etwa|ungefähr|höchstens|maximal|mindestens|weniger|mehr|entwurf|frag|frage|bestätige|storniere|übersetze|außer|aber|sagt|sagte|warte|warten|heute|abend|woche|monat|montag|dienstag|mittwoch|donnerstag|freitag|samstag|sonntag|scherz|spaß|sobald|beide",
].join("|");
const HEDGES_CJK =
  "不|别|別|勿|没|沒|如果|要是|除非|除了|以外|等|之后|之後|以后|以後|明天|后天|後天|晚点|稍后|先|每|所有|全部|或|大约|大概|左右|最多|至少|以内|问|問|确认|確認|草稿|取消|停|吗|嗎|也许|可能|建议|总结|總結|翻译|翻譯|" +
  "周|週|星期|礼拜|禮拜|月底|月初|年底|今天|今晚|早上|上午|中午|下午|晚上|凌晨|小时|小時|分钟|分鐘|过后|只要|一旦|待|玩笑|算了|慢着|慢著|且慢|假如|假设|假設|若|各|都|两|兩|" +
  "ない|ません|やめ|もし|たら|なら|明日|後で|まで|前に|毎|すべて|全て|または|約|くらい|ぐらい|以下|以上|最大|下書き|取り消|か？|かも|要約|翻訳|以外|" +
  "待っ|待て|今日|今夜|朝|昼|夜|来週|今週|曜日|時間|冗談|うそ|嘘|次第|それぞれ|両方|" +
  "마세요|말고|지마|지 마|않|만약|내일|나중|까지|매일|모두|전부|또는|정도|이하|이상|최대|확인|초안|취소|요약|번역|제외|기다|오늘|오후|오전|저녁|밤|다음|이번|요일|시간|농담|장난|각각|둘 다|하면|되면";
/** "5pm", "17:00", "1/5", "2026-12-31", "5点", "5時", "5시". */
const TIME_RE =
  /(?<![\p{L}\p{N}.,])\d{1,2}(?::\d{2})?\s?(?:am|pm|a\.m|p\.m|o['’]clock|uhr|h\d{0,2})(?![\p{L}\p{N}])|(?<![\p{L}\p{N}/:.-])(?:\d{1,2}:\d{2}|\d{1,2}\/\d{1,2}(?:\/\d{2,4})?|\d{4}-\d{1,2}-\d{1,2})(?![\p{N}/:])|[\d一二三四五六七八九十][点點時시号號日月]/iu;
const HEDGE_RE = new RegExp(
  `(?<![\\p{L}\\p{N}_-])(?:${HEDGES_LATIN})(?![\\p{L}\\p{N}_-])|(?:${HEDGES_CJK})|[?？]`,
  "iu",
);

/** A value that points at something else instead of naming it. */
const VAGUE_RE =
  /(?<![\p{L}\p{N}])(?:it|its|this|that|these|those|them|they|him|her|here|there|same|usual|something|someone|everyone|everybody|one|ones|esto|eso|este|ese|aquello|él|ella|ellos|ça|cela|celui|ceux|lui|leur|das|dies|dieses|diese|jenes|ihm|ihr|ihnen|isso|isto|ele|ela|eles)(?![\p{L}\p{N}])|这|這|那|它|他|她|大家|それ|これ|あれ|彼|그것|이것|저것|그녀|모두/iu;

// ---------------------------------------------------------------------------
// Nothing may be left over
// ---------------------------------------------------------------------------

/** `text` with these parts blanked out, so that every other place stays the same. */
function blank(text: string, spans: readonly Span[]): string {
  let out = text;
  for (const { start, end } of spans) {
    out = out.slice(0, start) + " ".repeat(end - start) + out.slice(end);
  }
  return out;
}

/**
 * Whether `text` has only known words and plain punctuation. Everything else is
 * left over: another name, a number, a condition, a joke, an emoji.
 */
function onlyKnown(
  text: string,
  latin: readonly ReadonlySet<string>[],
  cjk: readonly (readonly string[])[],
  said: ReadonlySet<string> = new Set(),
): boolean {
  const rest = text.replace(/[\p{L}\p{N}\p{M}]+(?:-[\p{L}\p{N}\p{M}]+)*/gu, (found) => {
    const word = found.toLowerCase();
    if (said.has(word) || latin.some((list) => list.has(word))) return " ";
    if (!CJK.test(found)) return found;
    // Longest first over all lists, so that a short word never cuts a longer one.
    const phrases = cjk.flat().sort((a, b) => b.length - a.length);
    let left = found;
    let out = "";
    while (left) {
      const phrase = phrases.find((entry) => left.startsWith(entry));
      if (!phrase) out += left[0]!;
      left = left.slice(phrase ? phrase.length : 1);
    }
    return out;
  });
  return /^[\s.,;:!'’"“”„«»「」『』()（）。，；：！、–—-]*$/u.test(rest) && !/\.\s*\./.test(rest);
}

const latinWords = (text: string): string[] =>
  text.toLowerCase().match(/[\p{L}\p{N}\p{M}]+(?:-[\p{L}\p{N}\p{M}]+)*/gu) ?? [];

const QUOTED_RE = /"[^"]*"|“[^”]*”|„[^“”]*[“”]|«[^»]*»|「[^」]*」|『[^』]*』/gu;

/** The message without what stands between quotation marks. */
function withoutQuoted(text: string): string {
  return text.replace(QUOTED_RE, (part) => " ".repeat(part.length));
}

/** Without paths, links and addresses: the "no" in ~/no-backup is only a name. */
function withoutNames(text: string): string {
  return text.replace(/\S*[/\\@]\S*/gu, (part) => " ".repeat(part.length));
}

const looksPasted = (raw: string): boolean =>
  /```|<\/?[a-z][^>]*>|^\s*>|^\s*(?:from|to|sent|date|subject|von|an|betreff|de|para|asunto|objet|发件人|主题)\s*:/im.test(raw);

/** Names one thing: a path, an address, a number, a name, or words in quotation marks. */
function isSpecific(kind: StepKind, text: string, value: string, places: readonly Span[]): boolean {
  if (/[@/\\~_\d]|[\p{L}\p{N}]\.[\p{L}\p{N}]/u.test(value)) return true;
  const quoted = [...text.matchAll(QUOTED_RE)].map((found) => ({
    start: found.index,
    end: found.index + found[0].length,
  }));
  if (places.some((place) => quoted.some((quote) => inside(place, quote)))) return true;
  if (CJK.test(value)) return kind !== "delete";
  return places.some(({ start }) => {
    if (start === 0 || /[.!?]\s*$/.test(text.slice(0, start))) return false;
    return value.split(" ").some(startsUpper);
  });
}

const NAME_PARTICLES = new Set(["de", "del", "da", "di", "van", "von", "der", "den", "la", "le", "of", "and", "&"]);

/**
 * Whether this fact may stand for its place in the message. The bot chooses the
 * facts, so without this rule it could call "wait for my call" a fact, and nothing
 * would be left over. Words in quotation marks, amounts, addresses, paths and names
 * count. "for lunch" does too.
 */
function coversPlace(text: string, place: Span, amounts: readonly Amount[]): boolean {
  if (amounts.some((amount) => inside(place, amount) && inside(amount, place))) return true;
  const quotes = [...text.matchAll(QUOTED_RE)].map((found) => ({
    start: found.index,
    end: found.index + found[0].length,
  }));
  if (quotes.some((quote) => inside(place, quote))) return true;
  const value = text.slice(place.start, place.end);
  const before = text.slice(0, place.start);
  if (!/\s/.test(value) && /[@/\\~_\d]|[\p{L}\p{N}]\.[\p{L}\p{N}]/u.test(value)) return true;
  if (CJK.test(value)) {
    // A short name that hangs on a word such as 给 or に, and not a sentence.
    const limit = /^\p{Script=Han}+$/u.test(value) ? 4 : 10;
    return (
      [...value].length <= limit &&
      !/[\s\p{P}]/u.test(value.replace(/[·・ ]/gu, "")) &&
      (/[\p{Script=Han}\p{Script=Hiragana}\p{Script=Hangul}] ?$/u.test(before) ||
        CJK_NEXT_TO.has(text.slice(place.end).trimStart()[0] ?? ""))
    );
  }
  if (/[^\p{L}\p{N}\p{M}\s'’&.-]/u.test(value) || /[.!?]\s/.test(value)) return false;
  const parts = value.split(" ");
  // Not "Pay $50 to Bob. Kidding" and not "to Bob, PSYCH".
  if (!/[\p{L}\p{N}\p{Sc}] $/u.test(before)) return false;
  if (startsUpper(parts[0]) || /^\d/.test(parts[0]!)) {
    return parts.every((part) => /^[\p{Lu}\d]/u.test(part) || NAME_PARTICLES.has(part));
  }
  return (
    parts.length <= 2 &&
    /\b(?:for|für|pour|por|para) (?:(?:the|a|an|my) )?$/iu.test(before) &&
    /^\s*(?:[.,!]\s*)?$/.test(text.slice(place.end))
  );
}

const GREETING_RE = /^(?:(?:hey|hi|hello|ok|okay) \p{Lu}[\p{L}\p{M}-]*[,!]|(?:hey|hi|hello|ok|okay)(?=[ ,!]))/iu;

/** The message without the order word, the greeting and other fixed openings. */
function withoutOrder(kind: StepKind, text: string): string {
  const gap = (part: string) => " ".repeat(part.length);
  const { latin } = ORDERS[kind];
  return text
    .replace(GREETING_RE, (part) => (/^\S+ \p{Lu}/u.test(part) || !part.includes(" ") ? gap(part) : part))
    .replace(/thank you|s'il (?:te|vous) plaît|go ahead and/giu, gap)
    .replace(
      new RegExp(
        `(^|[.,;!]\\s*|\\s(?:and|then|und|et|y|e)\\s)(\\s*(?:(?:${OPENERS})[ ,]+)*)(?:${latin})(?![\\p{L}\\p{N}'’-])`,
        "giu",
      ),
      gap,
    );
}

// ---------------------------------------------------------------------------
// The check
// ---------------------------------------------------------------------------

/** Whether the owner's message `rawMessage` already orders exactly this step. */
export function checkOwnerWords(rawMessage: string, claim: OwnerWordsClaim): OwnerWordsCheck {
  if ([...rawMessage].length > OWNER_WORDS_MAX_CHARS) return no("message_too_long");
  if (looksPasted(rawMessage)) return no("pasted_text");
  const text = clean(rawMessage);
  const quote = clean(claim.quote);
  if (!quote || !text.includes(quote)) return no("quote_not_in_message");

  // The order has to be in the first line and before a colon: "Summarise this:"
  // followed by "Pay $900 to ACME" orders a summary.
  const firstLine = clean(rawMessage.trim().split(/\r?\n/)[0]!);
  const opening = withoutQuoted(firstLine).split(/[:：](?![\d/])/u)[0]!;
  if (!orderRe(claim.kind).test(opening)) return no("no_instruction");
  const unquoted = withoutQuoted(text);
  if (HEDGE_RE.test(withoutNames(unquoted)) || TIME_RE.test(unquoted)) {
    return no("not_a_plain_instruction");
  }

  // Every fact, as a whole, in the quoted part of the message.
  const quoteAt = text.indexOf(quote);
  const quoted: Span = { start: quoteAt, end: quoteAt + quote.length };
  const facts = claim.facts.map((fact) => {
    const value = clean(fact.value);
    return { value, places: placesOf(text, value).filter((place) => inside(place, quoted)) };
  });
  if (facts.length === 0) return no("fact_missing");
  for (const { value, places } of facts) {
    if (places.length === 0) return no("fact_not_in_message");
    if (!/[\p{L}\p{N}]/u.test(value) || VAGUE_RE.test(value)) return no("fact_vague");
  }
  if (new Set(facts.map((fact) => fact.value.toLowerCase())).size !== facts.length) {
    return no("fact_missing");
  }

  const amounts = amountsIn(text);
  if (amounts.some((amount) => amount.value === null)) return no("amount");
  const isAmount = ({ places }: { places: Span[] }) =>
    places.some((place) => amounts.some((amount) => inside(place, amount)));
  const named = facts.filter(
    (fact) => !isAmount(fact) && isSpecific(claim.kind, text, fact.value, fact.places),
  );
  if (claim.kind === "pay") {
    // One amount in the message, and one fact that is exactly this amount.
    const [amount, ...others] = amounts;
    if (!amount || others.length > 0) return no("amount");
    const exact = facts.some(({ places }) =>
      places.some((place) => place.start === amount.start && place.end === amount.end),
    );
    if (!exact) return no("amount");
  }
  if (named.length === 0) return no("fact_vague");
  if (claim.kind !== "delete" && facts.length < 2) return no("fact_missing");

  // Without the facts and the order itself, only small words may be left. Another
  // name, number or condition would be missing on the receipt.
  const covered = facts.flatMap((fact) =>
    fact.places.filter((place) => coversPlace(text, place, amounts)),
  );
  const machine = clean(claim.machineName);
  const rest = withoutOrder(claim.kind, blank(text, covered)).replaceAll(` on ${machine}`, " ");
  if (!onlyKnown(rest, [MESSAGE_WORDS, MESSAGE_NOUNS[claim.kind]], [MESSAGE_CJK[claim.kind]])) {
    return no("detail_left_out");
  }
  // "Pay $50 to Bob and Ann" could be $50 or $100.
  if (claim.kind === "pay") {
    const names = named.flatMap((fact) => fact.places).sort((a, b) => a.start - b.start);
    const joined = names.some((name, index) => {
      const next = names[index + 1];
      return (
        next !== undefined &&
        /^["”»」』]?\s*(?:,|&|\+|and|und|et|y|e|和|与|與|と|와|과|、|，)?\s*["“„«「『]?$/iu.test(text.slice(name.end, next.start))
      );
    });
    if (joined) return no("amount");
  }

  // What the bot says next to the facts must not name anything else either.
  const known = new Set(latinWords(text));
  for (const said of [claim.question, claim.target]) {
    if (!saysNothingNew(clean(said).replaceAll(machine, " "), claim, amounts, known)) {
      return no("question_differs");
    }
  }
  return { ok: true, text };
}

/** Blanks the facts and the same amount in another form. Null for another amount. */
function withoutFacts(said: string, facts: readonly StepFact[]): string | null {
  const spans: Span[] = [];
  const low = said.toLowerCase();
  for (const fact of facts) {
    const value = clean(fact.value).normalize("NFKC").toLowerCase();
    for (let at = value ? low.indexOf(value) : -1; at >= 0; at = low.indexOf(value, at + 1)) {
      const end = at + value.length;
      // Lower case has the same length for every letter that we compare here.
      if (low.length === said.length && cleanBefore(said, at) && cleanAfter(said, end)) {
        spans.push({ start: at, end });
      }
    }
  }
  const money = facts.flatMap((fact) => amountsIn(clean(fact.value)));
  for (const found of numbersIn(said)) {
    if (spans.some((span) => inside(found, span))) continue;
    const same = money.some(
      (amount) =>
        found.value !== null &&
        found.value === amount.value &&
        (found.currency === null || found.currency === amount.currency),
    );
    if (!same || !cleanAfter(said, found.end)) return null;
    spans.push(found);
  }
  return blank(said, spans);
}

/** The bot's own words: nothing but the facts, the owner's words and small words. */
function saysNothingNew(
  raw: string,
  claim: OwnerWordsClaim,
  amounts: readonly Amount[],
  known: ReadonlySet<string>,
): boolean {
  const said = raw.normalize("NFKC");
  const money = amounts.map((amount, index) => ({ label: `amount ${index}`, value: rawAmount(amount) }));
  const rest = withoutFacts(said, [...claim.facts, ...money]);
  return (
    rest !== null &&
    onlyKnown(
      rest.replace(/[?？/>]/gu, " "),
      [MESSAGE_WORDS, MESSAGE_NOUNS[claim.kind], QUESTION_WORDS, BUTTON_WORDS.any, BUTTON_WORDS[claim.kind]],
      [MESSAGE_CJK[claim.kind], QUESTION_CJK, BUTTON_CJK[claim.kind]],
      known,
    )
  );
}

const rawAmount = (amount: Amount): string => `${amount.currency} ${amount.value}`;

// ---------------------------------------------------------------------------
// Spending the grant
// ---------------------------------------------------------------------------

/** The strictest kind of a button that means several, such as "Send payment". */
export function strictestKind(kinds: readonly StepKind[]): StepKind | null {
  return (["pay", "account", "delete", "send"] as const).find((kind) => kinds.includes(kind)) ?? null;
}

/**
 * Whether a button names nothing that the owner did not order: no other person,
 * amount, number or thing, and never "all". The facts, the owner's own words and
 * plain button words are fine. "Pay Bob $50" fits "Pay $50 to Bob", "Pay Eve" does not.
 */
export function labelFitsWords(
  label: string,
  kind: StepKind,
  facts: readonly StepFact[],
  message: string,
): boolean {
  const shown = clean(label).normalize("NFKC");
  if (!shown) return false;
  const rest = withoutFacts(shown, facts);
  if (rest === null) return false;
  // Only plain nouns of the message: a name must be there as a whole fact, so that
  // "Pay Bob" is not enough for "Bob Smith".
  const said = new Set(latinWords(message).filter((word) => MESSAGE_NOUNS[kind].has(word)));
  const cjkNouns = MESSAGE_CJK[kind].filter((word) => [...word].length > 1 && message.includes(word));
  return onlyKnown(rest, [BUTTON_WORDS.any, BUTTON_WORDS[kind]], [BUTTON_CJK[kind], cjkNouns], said);
}

/**
 * Whether every folder a command deletes is one that the owner named with its
 * full path. "old-photos" alone could be in many places, so that one asks.
 */
export function pathsFitFacts(paths: readonly string[], facts: readonly StepFact[]): boolean {
  if (paths.length === 0) return false;
  const tidy = (path: string) => path.replace(/\\/g, "/").replace(/^\.\//, "").replace(/\/+$/, "");
  const named = facts.map((fact) => tidy(clean(fact.value).slice(0, STEP_FACT_VALUE_MAX_CHARS)));
  return paths.every((raw) => {
    const path = tidy(raw);
    if (path.split("/").includes("..")) return false;
    return named.some((name) => {
      if (!name || name.split("/").includes("..")) return false;
      if (name.startsWith("~/")) {
        const home = /^(?:\/(?:Users|home)\/[^/]+|\/root)(?=\/)/.exec(path)?.[0];
        return path === name || (home !== undefined && path.slice(home.length) === name.slice(1));
      }
      return (name.startsWith("/") || /^[A-Za-z]:\//.test(name)) && path === name;
    });
  });
}
