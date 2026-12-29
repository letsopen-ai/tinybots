/**
 * "The owner's own words": when the owner's current chat message already says
 * exactly what to pay, send, delete or change, the bot does not ask again, and
 * no passkey is needed. This check is then the only guard, so it is strict and
 * it says no whenever it is not sure. A no costs one normal question.
 *
 * It never trusts the model: the caller passes the stored message, and every
 * fact has to be in it word for word. `bot-do.ts` picks the message, and the
 * Hub runs this check again before it writes the grant.
 */

import {
  STEP_FACT_VALUE_MAX_CHARS,
  sanitizeStepLine,
  type StepFact,
  type StepKind,
} from "@tinybots/protocol";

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
  "max(?:imum)?(?=\\s*[\\p{Sc}\\d])|maximum|minimum",
  // Spanish and Portuguese
  "nunca|jamás|sin|si|cuando|después|antes|hasta|luego|mañana|cada|todo|todos|todas|o|u|quizás|quizá|aproximadamente|máximo|menos|más|borrador|pregunta|pregúntame|confirma|cancela|resume|traduce|excepto|salvo|pero|dice|dijo",
  "não|sem|se|quando|depois|até|amanhã|ou|talvez|cerca|mais|rascunho|pergunte|confirme|cancele|resuma|traduza|exceto|mas|disse|diz|tudo",
  // French
  "ne|pas|n['’]\\p{L}+|sans|quand|après|avant|jusqu\\p{L}*|demain|chaque|tout|tous|toutes|environ|moins|plus|brouillon|demande|confirme|annule|résume|traduis|sauf|mais|dit",
  // German
  "nicht|kein|keine|keinen|nie|ohne|wenn|falls|nachdem|bevor|bis|später|morgen|jeden|alles|alle|oder|vielleicht|etwa|ungefähr|höchstens|maximal|mindestens|weniger|mehr|entwurf|frag|frage|bestätige|storniere|übersetze|außer|aber|sagt|sagte",
].join("|");
const HEDGES_CJK =
  "不|别|別|勿|没|沒|如果|要是|除非|除了|以外|等|之后|之後|以后|以後|明天|后天|後天|晚点|稍后|先|每|所有|全部|或|大约|大概|左右|最多|至少|以内|问|問|确认|確認|草稿|取消|停|吗|嗎|也许|可能|建议|总结|總結|翻译|翻譯|" +
  "ない|ません|やめ|もし|たら|なら|明日|後で|まで|前に|毎|すべて|全て|または|約|くらい|ぐらい|以下|以上|最大|下書き|取り消|か？|かも|要約|翻訳|以外|" +
  "마세요|말고|지마|지 마|않|만약|내일|나중|까지|매일|모두|전부|또는|정도|이하|이상|최대|확인|초안|취소|요약|번역|제외";
const HEDGE_RE = new RegExp(
  `(?<![\\p{L}\\p{N}_-])(?:${HEDGES_LATIN})(?![\\p{L}\\p{N}_-])|(?:${HEDGES_CJK})|[?？]`,
  "iu",
);

/** A value that points at something else instead of naming it. */
const VAGUE_RE =
  /(?<![\p{L}\p{N}])(?:it|its|this|that|these|those|them|they|him|her|here|there|same|usual|something|someone|everyone|everybody|one|ones|esto|eso|este|ese|aquello|él|ella|ellos|ça|cela|celui|ceux|lui|leur|das|dies|dieses|diese|jenes|ihm|ihr|ihnen|isso|isto|ele|ela|eles)(?![\p{L}\p{N}])|这|這|那|它|他|她|大家|それ|これ|あれ|彼|그것|이것|저것|그녀|모두/iu;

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
  if (HEDGE_RE.test(withoutNames(withoutQuoted(text)))) return no("not_a_plain_instruction");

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

  // Numbers and addresses that no fact shows would be missing on the receipt.
  const covered = facts.flatMap((fact) => fact.places);
  for (const found of text.matchAll(/[^\s"“”„«»「」『』()]*[\p{Nd}@][^\s"“”„«»「」『』()]*/gu)) {
    const token = found[0].replace(/[.,;:!。，；：！]+$/u, "");
    const span = { start: found.index, end: found.index + token.length };
    const shown = covered.some((place) => place.start < span.end && place.end > span.start);
    if (!shown) return no("detail_left_out");
  }

  // What the bot says next to the facts must not name another amount or address.
  const said = clean(`${claim.question} ${claim.target}`).replaceAll(clean(claim.machineName), " ");
  const saidNumbers = numbersIn(said);
  for (const found of said.matchAll(/\S*[\p{Nd}@]\S*/gu)) {
    const token = found[0].replace(/^["“'(]+|["”'?).,;:!]+$/gu, "");
    if (placesOf(text, token).length > 0) continue;
    const at = found.index + found[0].indexOf(token);
    const number = saidNumbers.find((entry) => entry.start < at + token.length && entry.end > at);
    const same = amounts.some(
      (amount) =>
        number?.value === amount.value &&
        (number.currency === null || number.currency === amount.currency),
    );
    if (!same) return no("question_differs");
  }
  return { ok: true, text };
}

// ---------------------------------------------------------------------------
// Spending the grant
// ---------------------------------------------------------------------------

/** The strictest kind of a button that means several, such as "Send payment". */
export function strictestKind(kinds: readonly StepKind[]): StepKind | null {
  return (["pay", "account", "delete", "send"] as const).find((kind) => kinds.includes(kind)) ?? null;
}

/** False when a button shows another amount than the owner wrote. */
export function labelFitsFacts(label: string, facts: readonly StepFact[]): boolean {
  const shown = numbersIn(clean(label));
  const money = shown.filter((found) => found.currency !== null);
  if (money.length === 0) return true;
  const said = facts.flatMap((fact) => amountsIn(clean(fact.value)));
  return money.every((found) =>
    said.some((amount) => found.value !== null && found.value === amount.value && found.currency === amount.currency),
  );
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
