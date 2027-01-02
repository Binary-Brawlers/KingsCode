# Profiling workspace interactions

Two local measurements cover the workspace: a browser profile with fake data, and a CPU and memory monitor for the real desktop app. Neither contacts an external service. Saved reports contain numbers, the platform and the CPU count, with no paths, titles, command lines or process names.

## Browser profile

Run this from the repository root on Linux or macOS with dependencies and Chromium installed. It uses production React in the web Vitest harness. The test loads the application at 1400 × 900 with a fake connection, 27 threads and two 40-turn conversations.

```sh
node scripts/workspace-performance.mjs web --runs 3 --out /tmp/web-before.json
```

The script runs the profile three times and prints the median of each number. To run the test once without the script:

```sh
NODE_ENV=production pnpm --filter @kingscode/web test:browser src/components/Sidebar.drag.browser.test.tsx -t 'profiles workspace interactions' --reporter=verbose --maxWorkers=1
```

Compare runs on the same machine with other builds stopped. Check the idle frame rate first.

- **Resize** moves the pointer across 50 frames and cancels the drag. The sidebar follows the pointer while the conversation keeps its size. The separate resize test checks release, cancellation, width limits, persistence, collapse and restore.
- **Toggle** opens and closes the sidebar six times with 220 ms between clicks. Look for long gaps even if the average looks good.
- **Type** inserts 20 characters. Moving the caret ten positions afterward should leave the draft store unchanged.
- **Scroll** moves up 70 pixels per frame for 40 frames. **Stream** then sends 20 updates to the last answer.
- **Switch** alternates between the two long threads six times. The individual timings run from router navigation until the destination answer appears in the DOM. Compare the first switch and the subsequent switches separately.

Each sample reports:

| Number                         | Meaning                                                                                                                                                            |
| ------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `frames`, `fps`, `worstMs`     | Animation frames, their average rate and the longest gap. A 60 Hz display has about 16.7 ms per frame.                                                             |
| `over22ms`, `over50ms`         | Gaps that missed a 60 Hz frame, and long frames                                                                                                                    |
| `layouts`, `styleRecalcs`      | Chromium's layout and style recalculation counts                                                                                                                   |
| `scriptPercent`, `taskPercent` | Share of elapsed time the main thread spent in JavaScript and in all tasks. The `Idle` values show background work, including the small cost of the frame counter. |

`Switch.firstMs` and `Switch.laterMedianMs` are the navigation times. `Memory` compares the JavaScript heap and DOM node count before and after the interactions, with garbage collected each time. Some growth is expected from caches and the second conversation. Look for an increase between builds.

`Leak.nodes` and `Leak.listeners` are DOM nodes and event listeners still held after 12 more thread switches and 12 more sidebar toggles. Both should stay near zero. The test fails at 15% growth.

### Targets

| Number                                                | Target                                                | Checked by the test |
| ----------------------------------------------------- | ----------------------------------------------------- | ------------------- |
| `Resize.chatResizes`                                  | 0                                                     | Yes                 |
| `Resize.layouts`                                      | About one per frame, for the sidebar alone            | No                  |
| `Resize.fps`                                          | About 50 on two cores without a graphics card         | No                  |
| `Resize.over50ms`, `Type.over50ms`, `Stream.over50ms` | 0                                                     | No                  |
| `Leak.nodes`, `Leak.listeners`                        | Near 0, below 15% of the total                        | Yes                 |
| Everything else                                       | No worse than the previous build across repeated runs | No                  |

`Resize.chatResizes` counts how often the conversation changed size during the drag, so it does not depend on machine speed. Resizing the chat on every pointer move ran at about 13 FPS for the same drag. The test also fails if the sidebar does not follow the pointer, since a drag that never started would leave the chat alone too. Timings vary with hardware and load, so they never fail a run.

![The sidebar covers part of the conversation while it is dragged wider](sidebar-live-resize.png)

## Manual desktop check

Drag the rail back and forth while reading a long message. Release at a different width and verify that the same sentence stays visible. Repeat with panel animations enabled and try interrupting the drag by switching windows. Check scrolling and switching threads with real history as well. The synthetic run excludes network latency and native window rendering.

## Desktop CPU and memory

Start KingsCode, then run this from the repository root on Linux or macOS:

```sh
node scripts/workspace-performance.mjs native --seconds 60 --out /tmp/native-before.json
```

Use a release build, since debug builds use more CPU. The monitor only reads process counters and needs no elevated access. It finds the running desktop app. If several are open, it asks for `--pid`. Press Ctrl+C to finish early and keep the results so far.

CPU is a percentage of one core, so it can exceed 100. Results are split into three groups:

- `app` is the desktop process with its embedded daemon.
- `webview` is the WebKit processes that draw the interface.
- `tools` is everything else the app started, such as agents, terminals and language servers. Processes that start and exit between two samples are missed. Use a smaller `--interval` to catch more of them.

On Linux, memory is PSS, which divides shared pages between the processes using them. If the system hides PSS for any process, the whole report uses RSS. macOS always uses RSS, which counts shared pages more than once and differs from Activity Monitor. The report's `memory` field records which was used.

macOS starts WebKit processes outside the app's process tree, so the monitor cannot tell KingsCode's from Safari's. It leaves them out and prints a note. To count them, quit Safari and other apps that use WebKit, then add `--include-webkit`.

Measure the same states in both builds, with the same threads and window size:

1. Idle: open a long thread, wait a minute, then measure for 60 seconds without touching the app.
2. Hidden: repeat with the window minimized.
3. In use: measure while you drag the sidebar, scroll and switch threads in the same order.
4. After use: leave the app alone for a minute and measure idle again. Compare its memory with the first idle report.

There are no fixed desktop limits yet because no reference machine has been measured. Idle CPU should stay close to zero in `app` and `webview`, and memory should settle after use.

## Compare two builds

Save a report from each build with different `--out` names. The script will not overwrite an existing report.

```sh
node scripts/workspace-performance.mjs compare /tmp/web-before.json /tmp/web-after.json
```

It prints both values and the change. It rejects reports of different kinds or from different platforms, CPU counts or memory measures. That does not prove two reports came from the same machine, so check that yourself. Treat a timing change as real only if it is larger than the spread between repeated runs of one build. Web reports keep every run under `runs`.

## CI

The **Workspace performance** workflow runs the browser profile on demand and uploads its report. Start it from the Actions tab once the workflow is on `main`. Only a test failure, such as the chat resizing during the drag, fails the run. Shared runners are too variable for timing comparisons.
