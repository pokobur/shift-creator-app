// 起動用エントリ: `npm run serve`（DATA_FILE と PORT は環境変数で変更可）
import { Store } from '../store/store.ts';
import { createAppServer } from './server.ts';

const port = Number(process.env.PORT ?? 3000);
const dataFile = process.env.DATA_FILE ?? new URL('../../data.json', import.meta.url).pathname;

const store = new Store(dataFile);
createAppServer(store).listen(port, () => {
  console.log(`shift-creator-app foundation server listening on http://localhost:${port}`);
});
