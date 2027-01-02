/** Asks before an action. Unlike `confirm`, it does not stop the videos behind it. */
export const ask = async (question: string, action: string, detail = '') => await choose(question, [action], detail) === action;

/** Returns the chosen one of `actions`, the last of which is the suggested one, or '' to do nothing. */
export function choose(question: string, actions: string[], detail = '') {
  const dialog = document.createElement('dialog');
  const title = document.createElement('h2');
  title.textContent = question;
  const text = document.createElement('p');
  text.textContent = detail;
  text.hidden = !detail;
  const buttons = document.createElement('div');
  buttons.className = 'actions';
  const button = (label: string, value: string) => {
    const control = document.createElement('button');
    control.textContent = label;
    control.onclick = () => dialog.close(value);
    buttons.append(control);
    return control;
  };
  // It may open while the user types, so Enter must not agree.
  button('Huỷ', '').autofocus = true;
  for (const action of actions) button(action, action);
  buttons.lastElementChild!.className = 'primary';
  dialog.append(title, text, buttons);
  dialog.setAttribute('aria-label', question);
  document.body.append(dialog);
  dialog.showModal();
  return new Promise<string>((resolve) => {
    dialog.onclose = () => {
      dialog.remove();
      resolve(dialog.returnValue);
    };
  });
}
