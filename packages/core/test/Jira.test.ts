import { expect, test } from "bun:test"
import * as Jira from "../src/Jira.ts"

const keys = (labels: Record<string, string>): ReadonlyArray<string> => Jira.keysOf(labels)

test("jira= names one ticket or several, each once; jira.N= adds more", () => {
  expect(keys({ jira: "DEMO-41", pr: "acme/demo#1" })).toEqual(["DEMO-41"])
  expect(keys({ "jira.2": "DEMO-43", jira: "DEMO-41, DEMO-42,DEMO-41" })).toEqual(["DEMO-41", "DEMO-42", "DEMO-43"])
  expect(Jira.ticketsOf("https://acme.atlassian.net", { jira: "DEMO-41" }).map(({ url }) => url)).toEqual([
    "https://acme.atlassian.net/browse/DEMO-41"
  ])
})

test("an entry that is no ticket key is left out", () => {
  expect(keys({ jira: "demo,DEMO-0,DEMO-41/../x,DEMO-42" })).toEqual(["DEMO-42"])
  expect(keys({ jira: "" })).toEqual([])
  expect(keys({})).toEqual([])
})
