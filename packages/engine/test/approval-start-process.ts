import pg from 'pg';
import { publishDefinition, type DefinitionScope } from '../src/definitions/index.js';
import { startRun } from '../src/runs/index.js';
import type { ConnectionSettings } from '../src/persistence/index.js';
process.once('message', async (message: {settings:ConnectionSettings;scope:DefinitionScope}) => {
  const pool = new pg.Pool(message.settings);
  try {
    const p = await publishDefinition(pool,message.scope,{flowRef:'process-restart',definitionVersion:'1',definition:{apiVersion:'v1.0',graph:{nodes:[{id:'a',type:'approval'}]}}});
    if (!('compiledPlanHash' in p.body)) throw new Error('publication failed');
    const r = await startRun(pool,message.scope,{flowRef:'process-restart',definitionVersion:'1',compiledPlanHash:p.body.compiledPlanHash,idempotencyKey:'start'});
    if (!('runId' in r.body)) throw new Error('start failed');
    process.send?.(r.body.runId);
  } catch { process.send?.(null); }
  finally {await pool.end(); process.disconnect?.();}
});
