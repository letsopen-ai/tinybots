/**
 * The only words that may stand in an owner's order, in the bot's question or on
 * a button without being a fact. A word that is missing here costs one normal
 * question, and a wrong word here can cost money. So: no names, no times, no
 * conditions ("on", "with", "by" can start one), and nothing that means "all".
 */

import type { StepKind } from "@tinybots/protocol";

const words = (text: string): ReadonlySet<string> => new Set(text.split(/\s+/).filter(Boolean));

/** Small words of the owner's message, and places such as "open the bank". */
export const MESSAGE_WORDS = words(`
  a an the my to for of in and then now please pls kindly just thanks open go
  bank shop store app website site browser
  el la los las un una mi mis al de del en para por y ahora gracias abre banco tienda favor
  le les l d mon ma mes à au aux du des dans pour et puis maintenant merci ouvre banque boutique veuillez
  der die das den dem ein eine einen mein meine meinen für und dann jetzt danke bitte öffne zu zum zur
  os as um uma meu minha ao do da dos em na e agora obrigado obrigada abra loja
`);

/** What such a step is about. In a message these need no fact of their own. */
export const MESSAGE_NOUNS: Readonly<Record<StepKind, ReadonlySet<string>>> = {
  pay: words(`payment money pago dinero paiement argent zahlung geld pagamento dinheiro`),
  send: words(`text message mail email e-mail mensaje correo texto courriel nachricht mensagem`),
  delete: words(`
    folder file album photo picture note document directory conversation chat email message playlist event contact
    carpeta archivo álbum foto nota documento dossier fichier photo ordner datei notiz dokument pasta arquivo`),
  account: words(`
    account display name user username email e-mail address profile
    cuenta nombre correo perfil compte nom adresse profil konto anzeigename profilname conta nome`),
};

/** Words that only the bot's question needs. */
export const QUESTION_WORDS = words(`
  shall should i do does it can may could would you want me go ahead ready confirm ok okay yes is this right proceed continue
  on with as exactly next step button click press sure
  debo quieres confirmar confirmas puedo dois je voulez-vous confirmer soll ich möchtest du bestätigen devo posso quer
`);

/** Verbs and small words of a button that say nothing about who, what or how much. */
export const BUTTON_WORDS: Readonly<Record<StepKind | "any", ReadonlySet<string>>> = {
  any: words(`
    confirm submit complete finish continue proceed approve authorize yes ok okay done now and the to anyway button
    confirmar enviar finalizar continuar aceptar sí ahora y el la
    confirmer valider envoyer terminer continuer oui maintenant et le
    bestätigen absenden abschließen weiter ja jetzt und
    concluir aceitar sim agora e o
  `),
  pay: words(`
    pay payment send transfer money buy purchase order place book checkout check out make your
    pagar pago comprar compra pedido realizar reservar transferir dinero
    payer paiement acheter achat passer commande commander virer argent réserver
    zahlen bezahlen zahlung zahlungspflichtig kaufen kauf bestellen bestellung aufgeben buchen überweisen geld senden
    pagamento fazer dinheiro
  `),
  send: words(`
    send message mail email e-mail reply post publish share
    mensaje correo publicar responder compartir
    message publier répondre partager
    senden nachricht veröffentlichen antworten teilen posten
    mensagem compartilhar
  `),
  delete: words(`
    delete remove erase forever permanently move trash bin
    eliminar borrar permanentemente mover papelera a
    supprimer effacer définitivement placer dans corbeille
    löschen entfernen endgültig dauerhaft in den papierkorb
    excluir apagar remover para lixeira
    rm rmdir rd
  `),
  account: words(`
    change update save set changes
    cambiar actualizar guardar cambios
    changer modifier enregistrer
    ändern aktualisieren speichern änderungen
    alterar atualizar salvar mudar alterações
  `),
};

/** Chinese, Japanese and Korean have no spaces, so these are cut out, longest first. */
const longestFirst = (text: string): readonly string[] =>
  [...words(text)].sort((a, b) => b.length - a.length);

const CJK_SMALL = `
  请 請 麻烦 麻煩 帮我 幫我 我的 给 給 把 将 將 向 到 的 现在 現在 立即 马上 馬上 谢谢 謝謝 并 並 和 与 與 然后 然後
  打开 打開 银行 銀行 商店 应用 應用 里 裡
  を に へ は の で と 今すぐ 今 私の お願いします お願い ください 下さい して 開いて 店 アプリ
  에게 한테 께 에서 에 을 를 의 로 으로 와 과 지금 부탁해요 부탁해 부탁드립니다 해주세요 해줘 주세요 줘요 줘 해 은행 열고`;

export const MESSAGE_CJK: Readonly<Record<StepKind, readonly string[]>> = {
  pay: longestFirst(`${CJK_SMALL}
    付款 支付 付 购买 購買 买 買 预订 預訂 订 訂 转账 轉帳 转 轉 汇款 匯款 汇 匯
    支払って 払って 購入して 買って 予約して 注文して 送金して 振り込んで
    결제 지불 구매 주문 예약 송금 이체 보내`),
  send: longestFirst(`${CJK_SMALL}
    发送 發送 发 發 寄 回复 回覆 转发 轉發 分享 邀请 邀請 邮件 郵件 消息 訊息 短信 簡訊 信息
    送信して 送って 投稿して 返信して 転送して 公開して メール メッセージ
    보내 전송 답장 공유 게시 메일 메시지`),
  delete: longestFirst(`${CJK_SMALL}
    删除 刪除 删掉 刪掉 移除 相册 相簿 文件夹 資料夾 文件 檔案 照片 聊天 邮件 郵件
    削除して 消して アルバム フォルダ フォルダー ファイル 写真
    삭제 지워 앨범 폴더 파일 사진`),
  account: longestFirst(`${CJK_SMALL}
    修改 更改 改成 改为 改為 改 设为 設為 设置 設定 更新 为 為 成 账户 帳戶 账号 帳號 名称 名稱 名字 邮箱 郵箱 地址
    変更して 設定して 更新して アカウント 名前 表示名 メールアドレス
    변경 설정 바꿔 계정 이름 이메일`),
};

export const QUESTION_CJK = longestFirst(`
  要 我 你 吗 嗎 可以 确认 確認 是否 现在 現在 就 这 這 笔 筆 个 個 一 下 这样 這樣 继续 繼續
  しますか ますか ですか か よろしい です 実行 이대로 할까요 하시겠습니까 보낼까요 맞나요`);

const CJK_BUTTON_SMALL = `
  立即 确认 確認 完成 提交 去 现在 現在 确定 確定 继续 繼續
  今すぐ 確定 する を に 完了 実行 はい
  지금 확인 하기 완료 확정 제출`;

export const BUTTON_CJK: Readonly<Record<StepKind, readonly string[]>> = {
  pay: longestFirst(`${CJK_BUTTON_SMALL}
    支付 付款 购买 購買 订单 訂單 下单 下單 结算 結算 预订 預訂 转账 轉帳 汇款 匯款
    支払い 支払う 払う 注文 購入 予約 送金 결제 지불 주문 구매 예약 송금 이체`),
  send: longestFirst(`${CJK_BUTTON_SMALL}
    发送 發送 消息 訊息 邮件 郵件 发布 發佈 发表 發表 回复 回覆 分享
    送信 メッセージ メール 投稿 公開 返信 共有 보내기 전송 메시지 메일 이메일 게시 답장 공유`),
  delete: longestFirst(`${CJK_BUTTON_SMALL}
    删除 刪除 永久 彻底 徹底 移到 移除 废纸篓 廢紙簍 回收站
    削除 完全に 永久に ゴミ箱に入れる ゴミ箱 삭제 영구 완전히 휴지통으로 이동`),
  account: longestFirst(`${CJK_BUTTON_SMALL}
    修改 更改 保存 儲存 更新 设置 設定 変更 변경 저장 수정 업데이트`),
};
