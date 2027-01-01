import { runAgent } from '@nquangit/f-kit';
import { createAndroidRootBypassModule } from '@nquangit/f-kit/android';

runAgent({ name: 'bypass-root' }, [createAndroidRootBypassModule()]);
