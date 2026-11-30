// Confirms the Anthropic key is present and valid. Never prints the key itself.
// Run: npm run check
import "dotenv/config";
import Anthropic from "@anthropic-ai/sdk";

const key = process.env.ANTHROPIC_API_KEY;

if (!key || (key.includes("xxxx") || key.includes("REPLACE_ME"))) {
  console.error("FAIL  ANTHROPIC_API_KEY is missing or still the placeholder.");
  console.error("      Edit .env, or set it as a Windows environment variable.");
  process.exit(1);
}

console.log(`key found   : length ${key.length}, prefix ${key.slice(0, 7)}…  (value never printed)`);
console.log(`classifier  : ${process.env.CLASSIFIER_MODEL}`);
console.log(`drafter     : ${process.env.DRAFTER_MODEL}`);
console.log("calling the API with a 1-token request…");

const client = new Anthropic({ apiKey: key });

try {
  const t0 = Date.now();
  const res = await client.messages.create({
    model: process.env.CLASSIFIER_MODEL,
    max_tokens: 5,
    messages: [{ role: "user", content: "Reply with the single word: ready" }],
  });
  const ms = Date.now() - t0;

  console.log(`\nOK    model replied: "${res.content[0].text.trim()}"`);
  console.log(`      latency ${ms} ms`);
  console.log(`      tokens  in ${res.usage.input_tokens} / out ${res.usage.output_tokens}`);
  console.log("\nAPI key verified. Ready.");
} catch (err) {
  console.error(`\nFAIL  ${err.status ?? ""} ${err.name}: ${err.message}`);
  if (err.status === 401) console.error("      401 = the key is wrong, revoked, or has a stray space/quote.");
  if (err.status === 404) console.error(`      404 = model name "${process.env.CLASSIFIER_MODEL}" not available to this account.`);
  if (err.status === 429) console.error("      429 = rate limited. Wait a moment and retry.");
  process.exit(1);
}
