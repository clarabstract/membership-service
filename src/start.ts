import { settingsFromEnvironment, startService } from 'service-surfaces-host';
import { service } from './index.ts';

await startService(service, settingsFromEnvironment(process.env));
