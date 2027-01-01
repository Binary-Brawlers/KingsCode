# Profiling workspace interactions

Run this test from the repository root with Chromium installed. It uses production React in the web Vitest harness. The test loads the application at 1400 × 900 with a fake connection, 27 threads and two 40-turn conversations.

```sh
NODE_ENV=production pnpm --filter @kingscode/web test:browser src/components/Sidebar.drag.browser.test.tsx -t 'profiles workspace interactions' --reporter=verbose --maxWorkers=1
```

Compare runs on the same machine with other builds stopped. Check the idle frame rate first. Each sample reports animation frame intervals, gaps over 22 ms, the longest gap, average FPS and the change in Chromium's layout count. A 60 Hz display has about 16.7 ms per frame. The timings are diagnostic and vary with hardware and load.

- **Resize** moves the pointer across 50 frames and cancels the drag. The line shows the proposed width while the conversation stays in place. The separate resize test checks release, cancellation, width limits, persistence, collapse and restore.
- **Toggle** opens and closes the sidebar six times with 220 ms between clicks. Look for long gaps even if the average looks good.
- **Type** inserts 20 characters. Moving the caret ten positions afterward should leave the draft store unchanged.
- **Scroll** moves up 70 pixels per frame for 40 frames. **Stream** then sends 20 updates to the last answer.
- **Switch** alternates between the two long threads six times. The individual timings run from router navigation until the destination answer appears in the DOM. Compare the first switch and the subsequent switches separately.

![The blue line previews the proposed sidebar width before release](sidebar-resize-guide.png)

For a desktop check, drag the rail back and forth while reading a long message. Release at a different width and verify that the same sentence stays visible. Repeat with panel animations enabled and try interrupting the drag by switching windows. Check scrolling and switching threads with real history as well. The synthetic run excludes network latency and native window rendering.
