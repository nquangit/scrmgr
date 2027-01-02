import { icon } from './icon.ts';
import { animate } from './motion.ts';

const stack = document.querySelector<HTMLElement>('#notices')!;
const history = document.querySelector<HTMLElement>('#activity-list')!;
const empty = document.querySelector<HTMLElement>('#activity-empty')!;
const badge = document.querySelector<HTMLElement>('#activity-count')!;
const timeFormat = new Intl.DateTimeFormat('vi-VN', { hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });
const activityLabels = { doing: 'Đang làm', done: 'Xong', error: 'Lỗi' };
type ActivityStatus = keyof typeof activityLabels;
let pending = 0;

export function addActivity(message: string, status: ActivityStatus, device?: string) {
  const row = document.createElement('li');
  const info = document.createElement('div');
  info.className = 'row-info';
  const text = document.createElement('div');
  const detail = document.createElement('small');
  const time = timeFormat.format(new Date());
  detail.textContent = device ? `${time} · ${device}` : time;
  const label = document.createElement('span');
  info.append(text, detail);
  row.append(info, label);
  history.prepend(row);
  if (history.children.length > 50) history.lastElementChild!.remove();
  empty.hidden = true;
  if (status === 'doing') pending++;

  function render() {
    text.textContent = message;
    label.textContent = activityLabels[status];
    label.className = status === 'error' ? 'error' : status === 'done' ? 'accent' : '';
    badge.textContent = String(pending);
    badge.hidden = pending === 0;
  }
  render();
  return (result: 'done' | 'error', summary: string) => {
    if (status === 'doing') pending--;
    status = result;
    message = summary;
    render();
  };
}

function makeNotice() {
  const card = document.createElement('div');
  card.className = 'notice';
  const text = document.createElement('span');
  text.className = 'notice-message';
  card.append(text);
  let leaving: Animation | undefined;
  function remove() {
    card.inert = true;
    leaving = animate(card, { opacity: 0, translate: '0 -8px' }, 120, 'cubic-bezier(.4, 0, 1, 1)');
    if (leaving) leaving.onfinish = () => card.remove();
    else card.remove();
  }

  return {
    card, remove,
    addClose() {
      const close = document.createElement('button');
      close.className = 'icon';
      close.append(icon('close'));
      close.setAttribute('aria-label', 'Đóng thông báo');
      close.onclick = remove;
      card.append(close);
    },
    show(message: string, error = false) {
      leaving?.cancel();
      card.inert = false;
      text.textContent = message;
      if (error) {
        card.classList.add('error');
        text.setAttribute('role', 'alert');
        this.addClose();
      }
      if (!card.isConnected) {
        stack.append(card);
        stack.scrollTop = stack.scrollHeight;
      }
    },
  };
}

export function reportError(message: string, device?: string) {
  addActivity(message, 'error', device);
  makeNotice().show(device ? `${device}: ${message}` : message, true);
}

export async function withNotice(progress: string, action: (update: (message: string) => void) => Promise<string | void>, device?: string) {
  const notice = makeNotice();
  const label = (message: string) => device ? `${device}: ${message}` : message;
  // "Đang mở màn hình…" is listed as "Mở màn hình" once it has ended.
  const summary = progress.replace(/^Đang (.)/, (_, first: string) => first.toUpperCase()).replace(/…$/, '');
  const finish = progress ? addActivity(progress, 'doing', device) : undefined;
  if (progress) notice.show(label(progress));
  try {
    const done = await action((message) => notice.show(label(message)));
    finish?.('done', done || summary);
    if (done) {
      notice.show(label(done));
      setTimeout(notice.remove, 4000);
    } else {
      notice.remove();
    }
    return true;
  } catch (error) {
    const message = String(error);
    if (finish) finish('error', `${summary}: ${message}`);
    else addActivity(message, 'error', device);
    notice.show(label(message), true);
    return false;
  }
}

/** Stays until the user acts on it or closes it, and comes back if `action` fails. Returns how to remove it. */
export function showActionNotice(message: string, label: string, action: () => Promise<boolean>) {
  const notice = makeNotice();
  const button = document.createElement('button');
  button.className = 'primary';
  button.textContent = label;
  button.onclick = async () => {
    notice.remove();
    if (!(await action())) notice.show(message);
  };
  notice.card.append(button);
  notice.addClose();
  notice.show(message);
  return notice.remove;
}

export function showForgetNotice(device: string, restore: () => void) {
  const message = `Đã quên ${device}`;
  const notice = makeNotice();
  const { card } = notice;
  const undo = document.createElement('button');
  undo.textContent = 'Hoàn tác';
  card.append(undo);
  addActivity('Đã quên thiết bị', 'done', device);
  notice.show(message);

  let remaining = 8000;
  let started = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let hovered = card.matches(':hover');
  function pause() {
    if (timer === undefined) return;
    clearTimeout(timer);
    timer = undefined;
    remaining -= performance.now() - started;
  }
  function resume(focus: EventTarget | null = document.activeElement) {
    if (!card.isConnected || timer !== undefined || hovered || (focus instanceof Node && card.contains(focus))) return;
    started = performance.now();
    timer = setTimeout(notice.remove, remaining);
  }
  card.onmouseenter = () => { hovered = true; pause(); };
  card.onmouseleave = () => { hovered = false; resume(); };
  card.addEventListener('focusin', pause);
  card.addEventListener('focusout', (event) => resume(event.relatedTarget));
  undo.onclick = () => {
    pause();
    notice.remove();
    void withNotice('Đang hoàn tác…', async () => {
      restore();
      return 'Đã khôi phục thiết bị.';
    }, device);
  };
  resume();
}

let pollError = '';
let pollNotice: ReturnType<typeof makeNotice> | undefined;

export function reportPoll(error = '') {
  if (error === pollError) return;
  pollError = error;
  pollNotice?.remove();
  pollNotice = error ? makeNotice() : undefined;
  pollNotice?.show(error, true);
  if (error) addActivity(error, 'error');
}
