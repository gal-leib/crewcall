import { expect, test } from "bun:test"
import { Option } from "effect"
import { AppRoute } from "../src/client/routes.ts"

test("Settings has its own address, and the Models page's old one still opens", () => {
  expect(Option.map(AppRoute.parse("/settings"), ({ _tag }) => _tag)).toEqual(Option.some("Settings"))
  expect(Option.map(AppRoute.parse("/models"), ({ _tag }) => _tag)).toEqual(Option.some("Models"))
})
