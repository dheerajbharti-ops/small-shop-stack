import { processEnv } from '../_shared/env.ts';
import { makeHandler } from './handler.ts';

Deno.serve(makeHandler(processEnv, fetch));
