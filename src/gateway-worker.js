// Private supervised process. The host exposes only the player catalog.
import { serve } from './gateway.js';

await serve(process.argv.slice(2));
