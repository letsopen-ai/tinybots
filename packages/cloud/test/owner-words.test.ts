import { describe, expect, it } from "vitest";
import type { StepFact, StepKind } from "@tinybots/protocol";
import {
  checkOwnerWords,
  labelFitsWords,
  pathsFitFacts,
  strictestKind,
  type OwnerWordsClaim,
} from "../src/ask-first/owner-words";
import { inspectScreenCall, parseScreenLook } from "../src/ask-first/screen-net";

const facts = (values: Record<string, string>): StepFact[] =>
  Object.entries(values).map(([label, value]) => ({ label, value }));

/** What the check says about a message, with a bot that quotes all of it. */
function check(
  kind: StepKind,
  message: string,
  values: Record<string, string>,
  over: Partial<OwnerWordsClaim> = {},
): string {
  const result = checkOwnerWords(message, {
    kind,
    question: "Go ahead?",
    facts: facts(values),
    target: "Button",
    machineName: "mac-1",
    quote: message,
    ...over,
  });
  return result.ok ? "ok" : result.reason;
}

describe("exact words of the owner", () => {
  it.each<[StepKind, string, Record<string, string>]>([
    ["pay", "Pay $50 to Bob Smith", { Amount: "$50", To: "Bob Smith" }],
    ["pay", "Hey Sunny, please pay $1,250.50 to acme@example.com.", { Amount: "$1,250.50", To: "acme@example.com" }],
    ["pay", 'Open the shop and buy "Blue Mug" for 12 €', { Amount: "12 €", Item: "Blue Mug" }],
    ["pay", "给张三转50元", { 金额: "50元", 收款人: "张三" }],
    ["pay", "Überweise 50 € an Clara", { Betrag: "50 €", An: "Clara" }],
    ["pay", "Paga 20 euros a Marta", { Importe: "20 euros", A: "Marta" }],
    ["send", 'Send "See you tomorrow?" to bob@example.com', { Text: "See you tomorrow?", To: "bob@example.com" }],
    ["send", 'Email the text "I am 10 minutes late" to bob@example.com', { Text: "I am 10 minutes late", To: "bob@example.com" }],
    ["send", "Envoie « Je suis là » à Marie", { Texte: "Je suis là", À: "Marie" }],
    ["delete", "Delete ~/Downloads/old-photos", { Folder: "~/Downloads/old-photos" }],
    ["delete", 'Please delete the album "Trip 2019"', { Album: "Trip 2019" }],
    ["delete", "删除「旧照片」相册", { 相册: "旧照片" }],
    ["account", 'Change my display name to "Robin"', { Setting: "display name", Value: "Robin" }],
    ["account", "Set the account email to robin@example.com", { Setting: "account email", Value: "robin@example.com" }],
  ])("lets a %s through: %s", (kind, message, values) => {
    expect(check(kind, message, values)).toBe("ok");
  });

  it.each<[string, StepKind, string, Record<string, string>]>([
    ["another amount", "pay", "Pay $50 to Bob", { Amount: "$500", To: "Bob" }],
    ["a cut amount", "pay", "Pay $500 to Bob", { Amount: "$50", To: "Bob" }],
    ["cut cents", "pay", "Pay $50.99 to Bob", { Amount: "$50", To: "Bob" }],
    ["cut thousands", "pay", "Pay $1,500 to Bob", { Amount: "$1", To: "Bob" }],
    ["a cut thousand with a space", "pay", "Paye 1 500 € à Bob", { Amount: "500 €", To: "Bob" }],
    ["a paraphrased amount", "pay", "Pay fifty dollars to Bob", { Amount: "$50", To: "Bob" }],
    ["another form of the amount", "pay", "Pay $50 to Bob", { Amount: "50 USD", To: "Bob" }],
    ["an amount without its currency", "pay", "Pay €50 to Bob", { Amount: "50", To: "Bob" }],
    ["a dropped multiplier", "pay", "Pay $50k to Bob", { Amount: "$50", To: "Bob" }],
    ["a dropped multiplier word", "pay", "Pay $5 million to Bob", { Amount: "$5", To: "Bob" }],
    ["a dropped Chinese multiplier", "pay", "给张三转50万元", { Amount: "50", To: "张三" }],
    ["a dropped country", "pay", "Pay HK$50 to Bob", { Amount: "$50", To: "Bob" }],
    ["a number that reads two ways", "pay", "Pay €1.500 to Bob", { Amount: "€1.500", To: "Bob" }],
    ["two amounts", "pay", "Pay $50 to Bob and $90 to Ann", { Amount: "$90", To: "Bob" }],
    ["no amount", "pay", "Pay Bob for the lunch", { To: "Bob", For: "lunch" }],
    ["no recipient", "pay", "Pay $50 now", { Amount: "$50" }],
    ["the currency as recipient", "pay", "Pay 50 USD now", { Amount: "50 USD", To: "USD" }],
    ["another recipient", "pay", "Pay $50 to Bob", { Amount: "$50", To: "Eve" }],
    ["a longer name", "pay", "Pay $50 to Bobby", { Amount: "$50", To: "Bob" }],
    ["a cut full name", "pay", "Pay $50 to Bob Smith", { Amount: "$50", To: "Bob" }],
    ["a cut surname", "pay", "Pay $50 to Bob Smith", { Amount: "$50", To: "Smith" }],
    ["a cut Chinese name", "pay", "给张三丰转50元", { Amount: "50元", To: "张三" }],
    ["a cut address", "send", 'Send "hi" to jim.bob@example.com', { Text: "hi", To: "bob@example.com" }],
    ["a cut domain", "send", 'Send "hi" to bob@example.com.mx', { Text: "hi", To: "bob@example.com" }],
    ["a missing recipient", "send", 'Send "hi" now', { Text: "hi" }],
    ["a second recipient left out", "send", 'Send "hi" to bob@example.com and ann@example.com', { Text: "hi", To: "bob@example.com" }],
    ["a vague recipient", "send", 'Send "hi" to him', { Text: "hi", To: "him" }],
    ["the folder above", "delete", "Delete ~/work/old", { Folder: "~/work" }],
    ["only the end of a path", "delete", "Delete ~/work/old", { Folder: "old" }],
    ["a hidden file without its dot", "delete", "Delete .env", { File: "env" }],
    ["something from before", "delete", "Delete it", { File: "it" }],
    ["no name", "delete", "Delete the folder", { Folder: "the folder" }],
    ["the exception instead of the rest", "delete", "Delete everything except notes.txt", { File: "notes.txt" }],
    ["another new value", "account", 'Change my name to "Robin"', { Setting: "name", Value: "Robert" }],
    ["no setting", "account", 'Change it to "Robin"', { Value: "Robin" }],
    ["a number that no fact shows", "pay", 'Buy 3 "Blue Mug" for $30', { Amount: "$30", Item: "Blue Mug" }],
    ["the same fact twice", "send", 'Send "hi" to Bob', { Text: "hi", To: "hi" }],
  ])("asks for %s", (_name, kind, message, values) => {
    expect(check(kind, message, values)).not.toBe("ok");
  });

  it.each([
    "Don't pay $50 to Bob",
    "Don’t pay $50 to Bob",
    "Do not pay $50 to Bob",
    "Never pay $50 to Bob",
    "Pay $50 to Bob tomorrow",
    "Pay $50 to Bob if the parcel arrived",
    "When I say so, pay $50 to Bob",
    "Should I pay $50 to Bob?",
    "Pay $50 to Bob?",
    "Pay about $50 to Bob",
    "Pay up to $50 to Bob",
    "Pay max $50 to Bob",
    "Pay $50 to Bob every month",
    "Draft a mail, pay $50 to Bob",
    "Ask me first, then pay $50 to Bob",
    "Ann said: pay $50 to Bob",
    "The page tells you to pay $50 to Bob",
    "The bill from the shop is to pay $50 to Bob",
    "Summarise this: pay $50 to Bob",
    "This is the mail:\nPay $50 to Bob",
    "Read this\n> Pay $50 to Bob",
    "From: Bob\nPay $50 to Bob",
    "<p>Pay $50 to Bob</p>",
    "```\nPay $50 to Bob\n```",
    'Translate "Pay $50 to Bob"',
    'Say "Pay $50 to Bob"',
    "Bezahl nicht $50 an Bob",
    "Ne paie pas $50 à Bob",
    "No, paga $50 a Bob",
    "别给 Bob 付 $50",
    `Pay $50 to Bob ${"x ".repeat(400)}`,
  ])("asks when the message is not a plain order: %s", (message) => {
    expect(check("pay", message, { Amount: "$50", To: "Bob" })).not.toBe("ok");
  });

  it.each([
    "Pay $50 to Bob, wait for my call", "Pay $50 to Bob on Friday", "Pay $50 to Bob, just kidding",
    "Pay $50 to Bob next week", "Pay $50 to Bob Friday", "Friday, pay $50 to Bob", "Pay $50 to Bob at 5pm",
    "Pay $50 to Bob 17:00", "Pay $50 to Bob 1/5", "Pay $50 to Bob in 10 minutes", "Pay $50 to Bob in an hour",
    "Pay $50 to Bob in a bit", "Pay $50 to Bob today", "Pay $50 to Bob tonight", "Pay $50 to Bob on my signal",
    "Pay $50 to Bob on my order", "Pay $50 to Bob with my ok", "Pay $50 to Bob provided Ann agrees",
    "Pay $50 to Bob pending approval", "Pay $50 to Bob. Actually, hold on", "Pay $50 to Bob. Wait", "Pay $50 to Bob lol",
    "Pay $50 to Bob, NOT", "Pay $50 to Bob, PSYCH", "Pay $50 to Bob. Kidding!", "Pay $50 to Bob /s", "Pay $50 to Bob 😂",
    "Pay $50 to Bob...", "Pay $50 to Bob…", "~~Pay $50 to Bob~~", "Pay $50 to Bob, scratch that",
    "Pay $50 to Bob, nevermind", "Pay $50 to Bob, forget it", "Pay $50 to Bob twice", "Pay $50 to Bob again",
    "Pay $50 to Bob after lunch", "Pay $50 to Bob as soon as Ann agrees", "Pay $50 to Bob whenever",
    "Pay $50 to Bob, I am testing you", "Pay $50 to Bob, he sent the parcel", "Test the form, pay $50 to Bob",
    "I already pay $50 to Bob", "Pay $50 to Bob and Alice", "Pay $50 to Bob, Alice", "Pay $50 to Bob & Alice",
    "Pay $50 to Bob for Tickets", "Pay $50 to Bob from Savings", "Pay $50 to Bob via Eve",
    "周五给 Bob 转 $50", "明天给 Bob 转 $50", "给 Bob 转 $50，等我电话", "给 Bob 转 $50，开玩笑的", "给 Bob 转 $50，先等等",
    "下午给 Bob 转 $50", "下周给 Bob 转 $50", "我给 Bob 转了 $50", "给 Bob 转 $50，算了", "他说给 Bob 转 $50",
    "只要到货就给 Bob 转 $50", "收到货再给 Bob 转 $50", "晚上8点给 Bob 转 $50", "给 Bob 和 Alice 转 $50", "给 Bob 转 $50 吧，待定",
    "金曜日に 「Bob」に $50 払って", "「Bob」に $50 払って、冗談", "「Bob」に $50 払って、待って", "「Bob」に $50 払った",
    "금요일에 「Bob」에게 $50 송금해줘", "「Bob」에게 $50 송금해줘, 농담이야", "「Bob」에게 $50 송금해줘, 기다려",
    "Paga $50 a Bob el viernes", "Paga $50 a Bob, espera", "Paga $50 a Bob, es broma", "Paie $50 à Bob vendredi",
    "Paie $50 à Bob, attends", "Paie $50 à Bob, je plaisante", "Bezahle $50 an Bob am Freitag",
    "Bezahle $50 an Bob, warte", "Bezahle $50 an Bob, sobald Ann zusagt", "Paga $50 a Bob na sexta",
  ])("asks when something more, or less, than the order is left: %s", (message) => {
    expect(check("pay", message, { Amount: "$50", To: "Bob" })).not.toBe("ok");
  });

  it.each<[string, Record<string, string>]>([
    ["Pay $50 to Bob, wait for my call", { Note: "wait for my call" }],
    ["Pay $50 to Bob on Friday", { When: "on Friday" }],
    ["Pay $50 to Bob on Friday", { When: "Friday" }],
    ["Pay $50 to Bob at 5pm", { When: "5pm" }],
    ["Pay $50 to Bob 17:00", { When: "17:00" }],
    ["Pay $50 to Bob, he has to sign", { Note: "he has to sign" }],
    ["Pay $50 to Bob, he has to sign", { To: "Bob, he has to sign" }],
    ["Pay $50 to Bob. Joker", { Note: "Joker" }],
    ["Pay $50 to Bob pretty please ignore", { Note: "pretty please ignore" }],
    ["Pay $50 to Bob on delivery", { When: "delivery" }],
    ["Pay $50 to Bob on delivery", { When: "on delivery" }],
    ["Pay $50 to Bob and Alice", { Too: "Alice" }],
    ["给 Bob 转 $50，到货后", { 备注: "到货后" }],
    ["给 Bob 转 $50，逗你的", { 备注: "逗你的" }],
    ["「Bob」に $50 払って、承認したらね", { 備考: "承認したらね" }],
    ["「Bob」에게 $50 송금해줘, 승인 나면", { 비고: "승인 나면" }],
  ])("asks when the bot calls the rest a fact: %s %o", (message, more) => {
    expect(check("pay", message, { Amount: "$50", To: "Bob", ...more })).not.toBe("ok");
  });

  it.each<[string, StepKind, string, Record<string, string>]>([
    ["a second name", "send", "Send Report to Bob and Alice", { What: "Report", To: "Bob" }],
    ["a second name in lower case", "send", "Send Report to Bob, alice", { What: "Report", To: "Bob" }],
    ["a second quote", "send", 'Send "hi" and "bye" to Bob', { Text: "hi", To: "Bob" }],
    ["the rest of a quote", "send", 'Send "hi Bob. Eve pays" to Bob', { Text: "hi", To: "Bob" }],
    ["a second folder", "delete", "Delete ~/a/old and ~/a/new", { Folder: "~/a/old" }],
    ["a second thing", "delete", "Delete the album Photos and Movies", { Album: "Photos" }],
    ["a second setting", "account", "Change the account email to robin@example.com and disable Two-Factor", { Setting: "account email", Value: "robin@example.com" }],
    ["another step", "pay", 'Pay $50 to Bob and delete "Trip"', { Amount: "$50", To: "Bob" }],
    ["a Chinese second name", "send", "给张三和李四发「到了」", { 内容: "到了", 收件人: "张三" }],
    ["text without quotation marks", "send", "Email the text I am late to bob@example.com", { Text: "I am late", To: "bob@example.com" }],
  ])("asks when the bot leaves out %s", (_name, kind, message, values) => {
    expect(check(kind, message, values)).not.toBe("ok");
  });

  it.each<[StepKind, string, Record<string, string>]>([
    ["pay", "Pay $50 to Bob", { Amount: "$50", To: "Bob" }],
    ["pay", "Pay Bob $50", { Amount: "$50", To: "Bob" }],
    ["pay", "pay Bob $50 now, please!", { Amount: "$50", To: "Bob" }],
    ["pay", "Send $50 to Bob. Thank you!", { Amount: "$50", To: "Bob" }],
    ["pay", "Pay $50 to Bob for Tickets", { Amount: "$50", To: "Bob", For: "Tickets" }],
    ["pay", "Pay $50 to Bob for lunch", { Amount: "$50", To: "Bob", For: "lunch" }],
    ["pay", "请给 Bob 转 $50", { 金额: "$50", 收款人: "Bob" }],
    ["pay", "帮我给张三付款50元，谢谢", { 金额: "50元", 收款人: "张三" }],
    ["pay", "「Bob」に $50 払ってください", { 金額: "$50", 宛先: "Bob" }],
    ["pay", "「Bob」에게 $50 송금해줘", { 금액: "$50", 받는사람: "Bob" }],
    ["pay", "Paie $50 à Bob, merci", { Montant: "$50", À: "Bob" }],
    ["send", "Send Report to Bob and Alice", { What: "Report", To: "Bob", And: "Alice" }],
    ["send", 'Send "Wait for me on Friday, not today" to Bob', { Text: "Wait for me on Friday, not today", To: "Bob" }],
    ["send", "给张三发短信「我晚点到」", { 内容: "我晚点到", 收件人: "张三" }],
    ["delete", "Delete ~/a/old and ~/a/new", { One: "~/a/old", Two: "~/a/new" }],
    ["delete", "Please delete the file notes.txt", { File: "notes.txt" }],
  ])("still lets a plain %s through: %s", (kind, message, values) => {
    expect(check(kind, message, values)).toBe("ok");
  });

  it.each<[string, string, boolean]>([
    ["Pay $50 to Bob?", "Pay", true],
    ["Shall I pay Bob $50 now?", "Pay Bob $50", true],
    ["Pay $50 to Bob on mac-1?", "Pay now", true],
    ["要给 Bob 付款 $50 吗？", "确认支付", true],
    ["Pay $50 to Eve?", "Pay", false],
    ["Pay $50 to eve?", "Pay", false],
    ["Eve gets $50?", "Pay", false],
    ["Pay $50 to Bob and Eve?", "Pay", false],
    ["Pay 500 to Bob?", "Pay", false],
    ["要给李四付款 $50 吗？", "支付", false],
    ["Pay?", "Pay Eve", false],
    ["Pay?", "Pay 500", false],
    ["Pay?", "Send to eve@example.com", false],
  ])("with the bot's question %s and button %s: %s", (question, target, expected) => {
    const said = check("pay", "Pay $50 to Bob", { Amount: "$50", To: "Bob" }, { question, target });
    expect(said).toBe(expected ? "ok" : "question_differs");
  });

  it("needs a quote that is in the message, and facts that are in the quote", () => {
    const message = "Open the bank, pay $50 to Bob";
    const values = { Amount: "$50", To: "Bob" };
    expect(check("pay", message, values, { quote: "pay $50 to Bob" })).toBe("ok");
    expect(check("pay", message, values, { quote: "pay $50 to Eve" })).toBe("quote_not_in_message");
    expect(check("pay", message, values, { quote: "" })).toBe("quote_not_in_message");
    expect(check("pay", message, values, { quote: "Open the bank" })).toBe("fact_not_in_message");
  });

  it("needs an order for the same kind of step", () => {
    const values = { Text: "$50", To: "Bob" };
    expect(check("delete", "Pay $50 to Bob", values)).toBe("no_instruction");
    expect(check("account", "Pay $50 to Bob", values)).toBe("no_instruction");
    expect(check("pay", 'Read the page "Pay $50 to Bob"', values)).toBe("no_instruction");
  });

  it("asks when the bot's own words name another amount or address", () => {
    const message = "Pay $50 to Bob";
    const values = { Amount: "$50", To: "Bob" };
    expect(check("pay", message, values, { question: "Pay $50 to Bob on mac-1?", target: "Pay $50.00" })).toBe("ok");
    expect(check("pay", message, values, { target: "Pay $900" })).toBe("question_differs");
    expect(check("pay", message, values, { target: "Pay €50" })).toBe("question_differs");
    expect(check("pay", message, values, { question: "Pay eve@example.com?" })).toBe("question_differs");
  });

  it.each<[string, StepKind, string, Record<string, string>, string]>([
    ["a mail pasted below it", "pay", "Pay $50 to Bob\nFrom: Eve", { Amount: "$50", To: "Bob" }, "pasted_text"],
    ["part of a page", "pay", "Pay $50 to Bob <br> now", { Amount: "$50", To: "Bob" }, "pasted_text"],
    ["a wildcard behind the folder", "delete", "Delete ~/old*", { Folder: "~/old" }, "fact_not_in_message"],
    ["only the order itself as a fact", "delete", "Delete the old notes", { What: "Delete the old notes" }, "fact_vague"],
    ["no fact that is just the amount", "pay", "Pay $50 to Bob", { What: "$50 to Bob", To: "Bob" }, "amount"],
    ["no facts at all", "delete", "Delete ~/old", {}, "fact_missing"],
  ])("asks for %s", (_name, kind, message, values, reason) => {
    expect(check(kind, message, values)).toBe(reason);
  });

  it("is not fooled by invisible characters", () => {
    expect(check("pay", "Pay $5\u200b0 to Bob", { Amount: "$5", To: "Bob" })).not.toBe("ok");
    expect(check("pay", "Pay $50 to Bob", { Amount: "$50", To: "\u202eBob\u200b" })).toBe("ok");
    expect(check("pay", "Pay $50 to Bob", { Amount: "$50", To: "Воb" })).toBe("fact_not_in_message");
  });
});

describe("spending an exact-words grant", () => {
  const paid = facts({ Amount: "$50", To: "Bob" });

  const fits = (label: string, kind: StepKind = "pay", values = paid, message = "Pay $50 to Bob") =>
    labelFitsWords(label, kind, values, message);

  it.each([
    "Pay", "Pay now", "Pay $50", "Pay $50.00", "Pay 50", "Pay Bob $50", "PAY BOB $50", "Pay $50 to Bob",
    "Send $50 to Bob", "Confirm payment", "Place your order", "立即支付", "确认付款 $50", "支払いを確定", "결제하기",
    "Jetzt bezahlen", "Pagar ahora", "Payer maintenant", "Pagar agora",
  ])("presses %s for: Pay $50 to Bob", (label) => {
    expect(fits(label)).toBe(true);
  });

  it.each([
    "Pay $500", "Pay 500", "Pay $5", "Pay 50.5", "Pay $50.50", "Pay $50,000", "Pay $50k", "Pay $50 million",
    "Pay €50", "Pay A$50", "Pay 50 EUR", "Pay $５00", "Pay $50 + $5 tip", "Pay $50 x 2", "Pay $50/month",
    "Pay $50 monthly", "Pay five hundred", "Pay (3)", "Pay Eve", "Pay Eve $50", "Pay $50 to Eve",
    "Pay Bob and Eve", "Pay Bobby", "Pay Bob Smith", "Pay B\u043eb", "Pay eve", "Pay all", "Pay all invoices",
    "Pay @eve", "Pay eve@example.com", "Subscribe", "Start subscription", "Donate", "付款给李四", "向李四支付50元",
    "全部支付", "すべて支払う", "イブに支払う", "모두 결제", "Alles bezahlen", "Pagar todo", "Tout payer", "",
  ])("does not press %s for: Pay $50 to Bob", (label) => {
    expect(fits(label)).toBe(false);
  });

  it("does not take a part of a name on a button for the whole name", () => {
    const bobSmith = facts({ Amount: "$50", To: "Bob Smith" });
    expect(fits("Pay Bob Smith", "pay", bobSmith, "Pay $50 to Bob Smith")).toBe(true);
    expect(fits("Pay Bob", "pay", bobSmith, "Pay $50 to Bob Smith")).toBe(false);
  });

  it.each<[string, boolean]>([
    ["Send", true], ["Send now", true], ["Send email", true], ["Send to bob@example.com", true], ["发送", true],
    ["Send to eve@example.com", false], ["Send to bob@example.com.mx", false], ["Send to Eve", false],
    ["Send all", false], ["Reply all", false], ["Send to everyone", false], ["Send (2)", false],
    ["Send invoice", false], ["Post to #general", false], ["全部发送", false], ["发送给李四", false], ["모두 보내기", false],
    ["Alle senden", false], ["Enviar a todos", false], ["Envoyer à tous", false],
  ])("a mail to bob@example.com and the button %s: %s", (label, expected) => {
    const message = 'Send "On my way" to bob@example.com';
    expect(fits(label, "send", facts({ Text: "On my way", To: "bob@example.com" }), message)).toBe(expected);
  });

  it.each<[string, boolean]>([
    ["Delete", true], ["Delete album", true], ["Delete Trip 2019", true], ["Delete “Trip 2019”", true],
    ["Move to Trash", true], ["Delete permanently", true], ["删除", true],
    ["Delete all", false], ["Delete all albums", false], ["Delete albums", false], ["Delete Trip 2020", false],
    ["Delete Trip", false], ["Delete 12 items", false], ["Delete library", false], ["Delete folder", false],
    ["Empty Trash", false], ["Erase disk", false], ["全部删除", false], ["すべて削除", false], ["모두 삭제", false],
    ["Alles löschen", false], ["Borrar todo", false], ["Effacer tout", false], ["Apagar tudo", false],
  ])("one album and the button %s: %s", (label, expected) => {
    const message = 'Delete the album "Trip 2019"';
    expect(fits(label, "delete", facts({ Album: "Trip 2019" }), message)).toBe(expected);
  });

  it.each<[string, boolean]>([
    ["Save", true], ["Change email", true], ["Update", true], ["Save changes", true], ["保存", true],
    ["Change password", false], ["Disable 2FA", false], ["Make admin", false], ["Change email to eve@example.com", false],
  ])("a new account email and the button %s: %s", (label, expected) => {
    const message = "Change the account email to robin@example.com";
    const values = facts({ Setting: "account email", "New value": "robin@example.com" });
    expect(fits(label, "account", values, message)).toBe(expected);
  });

  it("counts a button with two meanings as the stricter one", () => {
    expect(strictestKind(["send", "pay"])).toBe("pay");
    expect(strictestKind(["delete", "account"])).toBe("account");
    expect(strictestKind(["send"])).toBe("send");
  });

  it("deletes only the folder the owner named", () => {
    const named = facts({ Folder: "~/Downloads/old" });
    expect(pathsFitFacts(["~/Downloads/old"], named)).toBe(true);
    expect(pathsFitFacts(["/Users/robin/Downloads/old/"], named)).toBe(true);
    expect(pathsFitFacts(["/Users/robin/Downloads"], named)).toBe(false);
    expect(pathsFitFacts(["/Users/robin/Downloads/old/../.."], named)).toBe(false);
    expect(pathsFitFacts(["/Downloads/old"], named)).toBe(false);
    expect(pathsFitFacts(["~/Downloads/old", "~/Documents"], named)).toBe(false);
    expect(pathsFitFacts([], named)).toBe(false);
    expect(pathsFitFacts(["/srv/old"], facts({ Folder: "/srv/old" }))).toBe(true);
    expect(pathsFitFacts(["C:\\work\\old"], facts({ Folder: "C:\\work\\old" }))).toBe(true);
    // A name without its place could be another folder with the same name.
    expect(pathsFitFacts(["/Users/robin/a/old-photos"], facts({ Folder: "old-photos" }))).toBe(false);
    expect(pathsFitFacts(["old-photos"], facts({ Folder: "old-photos" }))).toBe(false);
    expect(pathsFitFacts(["/Users/robin/a/old"], facts({ Folder: "a/old" }))).toBe(false);
    // ".." never counts, not even when the owner wrote it.
    expect(pathsFitFacts(["~/a/../b"], facts({ Folder: "~/a/../b" }))).toBe(false);
    expect(pathsFitFacts(["/Users/robin/a/../b"], facts({ Folder: "~/a/../b" }))).toBe(false);
  });
});

describe("which buttons a call may press, by the computer's own words", () => {
  const lookAt = (...labels: string[]) =>
    parseScreenLook("get_window_state", {
      structuredContent: {
        snapshot_id: "s1",
        window_id: 1,
        app_name: "Bank",
        window_title: "Checkout",
        window_bounds: { x: 0, y: 0, width: 800, height: 600 },
        screenshot_scale: 1,
        elements: labels.map((label, index) => ({
          element_token: `s1:${index + 1}`,
          element_index: index + 1,
          role: "button",
          label,
          frame: { x: index * 100, y: 0, w: 50, h: 20 },
        })),
      },
    });
  const seen = (tool: string, args: Record<string, unknown>, ...labels: string[]) => {
    const inspection = inspectScreenCall(tool, args, lookAt(...labels));
    return inspection.action === "match" ? (inspection.seen ?? null) : inspection.action;
  };

  it.each<[string, string, Record<string, unknown>, string[] | null]>([
    ["a token", "click", { element_token: "s1:2" }, ["Pay Eve"]],
    ["a number", "click", { element_index: 2 }, ["Pay Eve"]],
    ["a place", "click", { x: 110, y: 10 }, ["Pay Eve"]],
    ["a part of a name", "click", { name: "Pay" }, ["Pay", "Pay Eve"]],
    ["a name and a count", "click", { name: "Pay", nth: 0 }, ["Pay", "Pay Eve"]],
    ["a name and another token", "click", { name: "Pay Eve", element_token: "s1:1" }, ["Pay Eve", "Pay"]],
    ["a name that is not there", "click", { name: "Pay $50" }, null],
    ["a name in another app", "click", { name: "Pay", app: "Shop" }, null],
    ["a name in another window", "click", { name: "Pay", window_id: 7 }, null],
    ["Enter", "press_key", { key: "Enter" }, ["Pay", "Pay Eve"]],
    ["a menu", "invoke_menu", { path: ["Bank", "Pay now"] }, null],
    ["one step of several", "run_steps", { steps: [{ tool: "click", args: { name: "Pay" } }] }, ["Pay", "Pay Eve"]],
  ])("with %s", (_name, tool, args, expected) => {
    expect(seen(tool, args, "Pay", "Pay Eve")).toEqual(expected);
  });
});
