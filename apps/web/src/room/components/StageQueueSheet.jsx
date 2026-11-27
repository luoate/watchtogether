import React from 'react';
import { Icon } from '../../icons.jsx';

// Phone queue bottom sheet + scrims for stage mode.
// Kept mounted so the slide-down has something to animate, and hidden with
// visibility so its buttons leave the tab order while closed.
export default function StageQueueSheet({
  stage,
  stageNarrow,
  queueSheetOpen,
  onCloseQueueSheet,
  stageImmersive,
  stagePanelsOpen,
  onCloseStagePanels,
  queuePanelNode,
  topicStripNode,
}) {
  return (
    <>
      {stage && stageNarrow ? (
        <>
          <button
            type="button"
            className={`stage-sheet-scrim${queueSheetOpen ? ' is-on' : ''}`}
            aria-label="收起队列"
            tabIndex={queueSheetOpen ? 0 : -1}
            onClick={onCloseQueueSheet}
          />
          <section
            className={`stage-sheet${queueSheetOpen ? ' is-on' : ''}`}
            role="dialog"
            aria-modal="true"
            aria-label="队列"
            aria-hidden={!queueSheetOpen}
          >
            <header className="stage-sheet-head">
              <span className="stage-sheet-title">队列</span>
              <button
                type="button"
                className="icon-button"
                onClick={onCloseQueueSheet}
                aria-label="收起队列"
              >
                <Icon name="chevron-down" size={16} />
              </button>
            </header>
            <div className="stage-sheet-body">
              {queuePanelNode}
              {topicStripNode}
            </div>
          </section>
        </>
      ) : null}

      {stage && stageImmersive && stagePanelsOpen ? (
        <button
          type="button"
          className="stage-panels-scrim"
          aria-label="收起面板"
          onClick={onCloseStagePanels}
        />
      ) : null}
    </>
  );
}
