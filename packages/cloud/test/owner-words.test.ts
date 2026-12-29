import { describe, expect, it } from "vitest";
import type { StepFact, StepKind } from "@tinybots/protocol";
import {
  checkOwnerWords,
  labelFitsFacts,
  pathsFitFacts,
  strictestKind,
  type OwnerWordsClaim,
} from "../src/ask-first/owner-words";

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
    ["send", "Email the text I am 10 minutes late to bob@example.com", { Text: "I am 10 minutes late", To: "bob@example.com" }],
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

  it("does not press a button with another amount", () => {
    expect(labelFitsFacts("Pay", paid)).toBe(true);
    expect(labelFitsFacts("Pay $50.00", paid)).toBe(true);
    expect(labelFitsFacts("Pay $54.90", paid)).toBe(false);
    expect(labelFitsFacts("Pay €50", paid)).toBe(false);
    expect(labelFitsFacts("Pay $50 + $5 tip", paid)).toBe(false);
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
