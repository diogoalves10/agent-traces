import assert from "node:assert/strict"
import { test } from "node:test"

test("o ambiente de testes corre TypeScript", () => {
  const n: number = 1 + 1
  assert.equal(n, 2)
})
