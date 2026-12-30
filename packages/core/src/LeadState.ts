/** How a project's lead is, and what the director can tell the app to do with it. */
import { Schema } from "effect"
import { Pane } from "./Pane.ts"

const inPane = { pane: Pane }

export const LeadState = Schema.TaggedUnion({
  Working: inPane,
  /** Its Stop hook listens for news. */
  Waiting: inPane,
  /** Rex says its turn is over, and nothing says it listens. */
  Idle: inPane,
  /** Its pane just opened and no turn has ended. */
  Starting: inPane,
  /** As `Starting`, for over a minute: its program may be asking something in its tab. */
  Stuck: inPane,
  Stopped: inPane,
  /** It exited and left its tab at a shell, which a Start refuses until the tab is closed. */
  Shell: inPane,
  /** The app made its project and no lead of it has started; `why` the last try did not. */
  Unstarted: { why: Schema.Option(Schema.String) },
  /** No launch record: the app cannot stop or start it. */
  ByHand: {},
  /** It was launched on another project's channel, where it is stopped and started. */
  Elsewhere: { channel: Schema.String }
})
export type LeadState = typeof LeadState.Type

/** Each names the pane the page read, so a tap cannot act on a lead that changed since. */
export const LeadAction = Schema.TaggedUnion({ Stop: inPane, Start: inPane, CloseTab: inPane, StartFirst: {} })
export type LeadAction = typeof LeadAction.Type
