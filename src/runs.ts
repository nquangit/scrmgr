import { runCommand } from './adb.ts';
import { deviceSerials, type MergedDevice } from './devices.ts';
import { syncList } from './list.ts';
import { outputText, outputView } from './output.ts';

interface Run {
  key: string;
  label: string;
  /** Serials of the device it runs on. None for a script that only uses the computer. */
  serials: string[];
  output: ReturnType<typeof outputText>;
  command?: ReturnType<typeof runCommand>;
  ended?: Promise<void>;
  stopping: boolean;
}

const $ = <T extends HTMLElement>(selector: string) => document.querySelector<T>(selector)!;
const isOn = (run: Run, device: MergedDevice) => deviceSerials(device).some((serial) => run.serials.includes(serial));

/** The project scripts that run inside the app, one per device or computer script. */
export function setupRuns(changed: () => void) {
  const panel = $('#project-output-panel');
  const choices = $('#project-runs');
  const stop = $<HTMLButtonElement>('#project-stop');
  const close = $<HTMLButtonElement>('#project-close');
  const form = $<HTMLFormElement>('#project-input');
  const input = form.querySelector('input')!;
  const view = outputView($('#project-output'), outputText());
  let runs: Run[] = [];
  let current: Run | undefined;
  // Covers a change of size as well as coming back to this page.
  new ResizeObserver(view.restoreScroll).observe($('#project-output'));

  async function stopRun(run: Run) {
    run.stopping = true;
    changed();
    try {
      await run.command?.stop();
    } catch (error) {
      run.stopping = false;
      changed();
      throw error;
    }
  }

  async function watch(run: Run, command: NonNullable<Run['command']>) {
    try {
      const code = await command.done;
      view.appendLine(run.output, code === null ? '(đã dừng)' : `(đã kết thúc, mã thoát ${code})`);
    } catch (error) {
      view.appendLine(run.output, String(error));
    } finally {
      run.command = undefined;
      run.stopping = false;
      changed();
    }
  }

  stop.onclick = () => {
    const run = current;
    if (run?.command && !run.stopping) stopRun(run).catch((error) => view.appendLine(run.output, String(error)));
  };
  close.onclick = () => {
    if (!current || current.command) return;
    runs = runs.filter((run) => run !== current);
    changed();
  };
  form.onsubmit = (event) => {
    event.preventDefault();
    const run = current;
    if (!run?.command) return;
    run.command.send(`${input.value}\n`).catch((error) => view.appendLine(run.output, String(error)));
    input.value = '';
  };

  return {
    isRunning: (device: MergedDevice) => runs.some((run) => run.command && isOn(run, device)),
    /** Resolves once the script runs. What already runs on the same device is stopped first. */
    async start(device: MergedDevice | undefined, project: string, script: string, args: Record<string, unknown>) {
      let run = runs.find((run) => device ? isOn(run, device) : run.key === `${project}\n${script}`);
      if (!run) {
        run = { key: device?.serial ?? `${project}\n${script}`, label: '', serials: [], output: outputText(), stopping: false };
        runs.push(run);
      }
      if (run.command) {
        await stopRun(run);
        await run.ended;
      }
      run.label = device?.model ?? script;
      run.serials = device ? deviceSerials(device) : [];
      const { output } = run;
      view.appendLine(output, `$ npm run ${script}`);
      const command = run.command = runCommand('frida_run_project', args, (text) => view.append(output, text));
      run.ended = watch(run, command);
      current = run;
      changed();
      await Promise.race([command.started, command.done]);
    },
    /** `page` is the device whose page this is on, or null if it is gone. */
    render(page?: MergedDevice | null) {
      const shown = page === undefined ? runs : runs.filter((run) => !run.serials.length || (page && isOn(run, page)));
      if (!current || !shown.includes(current)) current = shown.at(-1);
      panel.hidden = !current;
      if (!current) return;
      const names = shown.map(({ label }) => label);
      syncList(choices, shown, ({ key }) => key, () => document.createElement('button'), (button, run) => {
        const name = names.indexOf(run.label) === names.lastIndexOf(run.label) || !run.serials.length
          ? run.label : `${run.label} (${run.serials[0]})`;
        button.textContent = `${name} · ${run.stopping ? 'đang dừng' : run.command ? 'đang chạy' : 'đã kết thúc'}`;
        button.title = run.serials[0] ?? run.key.split('\n')[0];
        button.setAttribute('aria-pressed', String(run === current));
        button.onclick = () => {
          current = run;
          changed();
        };
      });
      view.show(current.output);
      stop.disabled = !current.command || current.stopping;
      close.disabled = Boolean(current.command);
      form.hidden = !current.command;
    },
  };
}
