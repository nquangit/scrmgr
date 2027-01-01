// Runs in com.android.phone. `frida.rs` passes the message as parameters and looks for SMS_SENT.
import { runAgent } from '@nquangit/f-kit';
import { injectSms } from '@nquangit/f-kit/android';

runAgent({ name: 'sms', waitForParameters: true }, [{
  name: 'sms',
  setup({ parameters, logger }) {
    if (injectSms(String(parameters.from), String(parameters.text), { logger })) console.log('SMS_SENT');
  },
}]);
