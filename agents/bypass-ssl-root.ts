import { runAgent } from '@nquangit/f-kit';
import { createAndroidRootBypassModule, createAndroidSslPinningBypassModule } from '@nquangit/f-kit/android';

runAgent({ name: 'bypass-ssl-root' }, [createAndroidSslPinningBypassModule(), createAndroidRootBypassModule()]);
