/**
 * Whether the owner's own words ask to save something. Text that a tool returned
 * may only be remembered when they do: a web page can tell the bot to save it and
 * to quote any other part of the owner's message. A language that is missing here
 * only means that the bot has to ask.
 */
const ASKS = [
  /(?<!\p{L})(?:remember|memori[sz]e|save|don['’]?t forget|do not forget|keep (?:this|that|these|it|in mind)|store (?:this|that|these|it)|note (?:this|that|these|it|down)|(?:make|take) (?:a )?note|write (?:this|that|these|it) down|add (?:\S+ ){1,6}memory)(?!\p{L})/iu,
  // German, French, Spanish, Portuguese, Italian, Dutch, Nordic languages, Russian.
  /(?<!\p{L})(?:merke?|speicher[en]?|notiere?|vergiss (?:das )?nicht|retiens|retenez|souviens-toi|enregistre[rz]?|mémorise[rz]?|n['’]oublie pas|recuerda|guarda(?:lo|la)?|memoriza|anota|no olvides|lembre(?:-se)?|guarde|salve|anote|não esqueça|ricorda(?:lo|ti)?|salva(?:lo|la)?|memorizza|non dimenticare|onthoud|bewaar|husk|lagre|gem|spara|kom ihåg|minns|запомни(?:те)?|сохрани(?:те)?|запиши(?:те)?)(?!\p{L})/iu,
  /记住|记下|记一下|记得|记录|保存|存下|存一下|存起来|别忘|不要忘|記住|記下|記得|記錄|儲存|別忘/u,
  /覚え|保存|記憶|記録|メモし|忘れないで|기억|저장|메모해|잊지 ?마/u,
];
const REFUSES =
  /(?<!\p{L})(?:don['’]?t|do not|never|no need to|without)\s+(?:remember|memori[sz]e|sav(?:e|ing)|keep|stor(?:e|ing)|not(?:e|ing)|add)(?!\p{L})|(?:不要|别|不用|無需|无需|別)(?:记住|记下|记录|保存|存|記)/iu;

export function asksToSave(words: string): boolean {
  return !REFUSES.test(words) && ASKS.some((pattern) => pattern.test(words));
}
