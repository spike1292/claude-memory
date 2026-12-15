import { foldDailyUsage } from '../hooks/lib/hook-io.mjs';

foldDailyUsage(new Date(process.argv[2]));
