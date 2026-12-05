// Registers the CSS stub loader. Use alongside tsx:
//   node --import tsx --import ./tests/loaders/register.mjs --test tests/*.test.ts
import { register } from 'node:module';
register('./css-stub.mjs', import.meta.url);
