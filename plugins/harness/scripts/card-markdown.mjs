export const CARD_FENCE = /^\s*(```|~~~)/;
export const CARD_HEADING = /^##\s+(.+?)\s*$/;
export const CARD_STATUS = /^\s*[-*]\s*状态\s*[:：]\s*(\w+)/;

export function stripCardComments(text) {
  return text.replace(/<!--[\s\S]*?(?:-->|$)/g, '');
}
