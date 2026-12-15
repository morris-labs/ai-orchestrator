import { readFileSync } from "node:fs";
if (readFileSync("src/cart.mjs", "utf8").includes("console.log")) {
  console.error("src/cart.mjs: no console.log");
  process.exit(1);
}
