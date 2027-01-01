import { runAgent } from '@nquangit/f-kit';
import { createAndroidSslPinningBypassModule } from '@nquangit/f-kit/android';

runAgent({ name: 'bypass-ssl' }, [createAndroidSslPinningBypassModule()]);
