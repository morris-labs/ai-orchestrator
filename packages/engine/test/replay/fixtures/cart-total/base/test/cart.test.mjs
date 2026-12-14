import assert from "node:assert/strict";
import { total } from "../src/cart.mjs";
assert.equal(total([{ price: 2 }, { price: 3 }]), 5);
console.log("ok");
