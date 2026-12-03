import { describe, expect, it } from 'vitest';
import { decodeCsv } from '../../server/csvPreview';

// Which code page a CSV that isn't UTF-8 was saved in (server/csvPreview). The bytes come from
// Python's gb18030 and cp1252 codecs.

const hex = (h: string) => Buffer.from(h.replace(/\s/g, ''), 'hex');

describe('decodeCsv', () => {
  it.each([
    ['Descrição,Preço,Situação\nCaneta,1,Ativo'],
    ['Situação\nAtivação'],
    ['Nome,Observação\nJoão,Ação concluída'],
    ['Produkt,Größe,Menge\nSchuh,42,3'],
    ['Größe,Höhe\nXL,180'],
    ['Rémy|München\nCafé|Paris'],
    ['Name;City\nAndré;Zürich\nÉTAT;über\n'],
    ['Quote,“smart” 10€\n'],
  ])('reads Western Excel text as Windows-1252: %s', (text) => {
    expect(decodeCsv(encode1252(text), false)).toBe(text);
  });

  it.each([
    // 项目,金额\n房租,3400\nA款,iPhone手机\n
    ['项目,金额\n房租,3400\nA款,iPhone手机\n', 'cfeec4bf2cbdf0b6ee0ab7bfd7e22c333430300a41bfee2c6950686f6e65cad6bbfa0a'],
    // 這個會議記錄,123\nPS遊戲機,A體\n (traditional, in GBK)
    ['這個會議記錄,123\nPS遊戲機,A體\n', 'df40828095fed768d39be49b2c3132330a 5053df5b91f299432c41f3770a'],
  ])('reads Chinese Excel text as GB18030: %s', (text, bytes) => {
    expect(decodeCsv(hex(bytes), false)).toBe(text);
  });
});

/** Windows-1252 bytes for text made of Latin-1 letters plus the few 0x80-0x9F signs used above. */
function encode1252(text: string): Buffer {
  const extra: Record<string, number> = { '€': 0x80, '“': 0x93, '”': 0x94 };
  return Buffer.from([...text].map((ch) => extra[ch] ?? ch.charCodeAt(0)));
}
