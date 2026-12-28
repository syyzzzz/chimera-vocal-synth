import {test, expect} from "bun:test";
import {sungWords} from "../src/show/words.ts";
test("Hangul stays unhyphenated across a rest and a held syllable", () => {
  const words = sungWords({bpm:60,t0:0,lyrics:"가",notes:[[60,1],[0,1],[60,1]]},
    [{text:"가",wordEnd:false},{text:"",melisma:true}] as Parameters<typeof sungWords>[1]);
  expect(words.shown).toEqual(["가","가"]);
  expect(words.times).toEqual([[0,1],[2,3]]);
});
