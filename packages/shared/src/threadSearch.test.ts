import { expect, it } from "vite-plus/test";
import { countThreadSearchOccurrences, findThreadSearchOccurrences } from "./threadSearch.ts";

it("finds non-overlapping occurrences without invalidating Unicode offsets", () => {
  expect(findThreadSearchOccurrences("Deploy the Deployment", "deploy")).toEqual([0, 11]);
  expect(findThreadSearchOccurrences("aaaa", "aa")).toEqual([0, 2]);
  expect(findThreadSearchOccurrences("İİİ needle", "needle")).toEqual([4]);
});

it("matches both Greek sigma forms without changing source offsets", () => {
  expect(findThreadSearchOccurrences("ΟΣ ος οσ", "Σ")).toEqual([1, 4, 7]);
  expect(findThreadSearchOccurrences("ΟΣ ος οσ", "ς")).toEqual([1, 4, 7]);
  expect(findThreadSearchOccurrences("İ ΟΣ", "Σ")).toEqual([3]);
});

it("matches straight and curly apostrophes without changing source offsets", () => {
  expect(findThreadSearchOccurrences("don't don’t", "don’t")).toEqual([0, 6]);
  expect(findThreadSearchOccurrences("İ don‘t", "don't")).toEqual([2]);
});

it("matches dotted capital I without changing source offsets", () => {
  expect(findThreadSearchOccurrences("📍 İstanbul ıstanbul i\u0307stanbul", "istanbul")).toEqual([
    3,
  ]);
  expect(findThreadSearchOccurrences("Istanbul istanbul", "İSTANBUL")).toEqual([0, 9]);
});

it.each([
  { text: "한 하 ế ê".normalize("NFD"), query: "하", offsets: [4] },
  { text: "한 하 ế ê".normalize("NFD"), query: "ê", offsets: [11] },
  { text: "café cafe\u0301", query: "cafe\u0301", offsets: [0, 5] },
  { text: "ê\u0301 ê", query: "ê", offsets: [3] },
  { text: "café cafe\u0301 cafe", query: "cafe", offsets: [11] },
  { text: "a+ê a+e\u0302", query: "a+ê", offsets: [0, 4] },
])("finds only whole canonical matches for $query", ({ text, query, offsets }) => {
  expect(findThreadSearchOccurrences(text, query)).toEqual(offsets);
  expect(countThreadSearchOccurrences(text, query)).toBe(offsets.length);
});
