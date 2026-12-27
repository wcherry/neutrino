import { createRoot } from 'react-dom/client';
import { App } from './App';
import { call } from './bus';
import { Vault } from './vault';
import './app.css';

/** What the phone asks about, and this TV's name in the account's device list: "LG OLED77C4PUA". */
async function tvName(): Promise<string> {
  const model = await call('com.webos.service.tv.systemproperty/getSystemInfo', { keys: ['modelName'] }, 3000).then((a) => a.modelName, () => null);
  return typeof model === 'string' && model ? `LG ${model.split('.')[0]}` : 'LG TV';
}

void tvName().then((name) => createRoot(document.getElementById('root')!).render(<App vault={new Vault()} tvName={name} />));
