import { missingEffect, missingName, missingWhat, type ClipPlan, type MomentPlan } from "../../shared/clip-plan";
import type { TimeRange } from "../../shared/clip-tracking";
import { formatTime } from "./Timeline";

/**
 * The players a 3D moment's story names but its tracking does not have
 * (ticket scl-hyt.1): who, and what the edited video leaves out for it. The
 * server derives it from the saved scene and tracking on every plan
 * (server/clip-plan.ts), so it stays until one of them is put right.
 */
export const MissingList = ({ missing }: { missing: MomentPlan["missing"] }) => (
  <ul className="ce-missing-list">
    {missing.map((player) => (
      <li key={player.track}>
        <strong>
          {missingName(player)} {missingWhat(player)}.
        </strong> {missingEffect(player)}
      </li>
    ))}
  </ul>
);

/** The editor's standing warning above the stage: every 3D moment with missing players, whatever is selected. */
export const MissingBar = ({ plan, onOpen }: { plan: ClipPlan; onOpen: (moment: TimeRange) => void }) => {
  const moments = plan.moments.filter((moment) => moment.missing.length > 0);
  if (moments.length === 0) return null;
  return (
    <section className="ce-missing" aria-label="Missing players">
      {moments.map((moment) => (
        <div key={moment.from} className="ce-missing-moment">
          <div className="ce-missing-head">
            <span>
              3D moment {formatTime(moment.from)} to {formatTime(moment.to)}
            </span>
            <button type="button" className="ce-mini" onClick={() => onOpen(moment)}>
              Open moment
            </button>
          </div>
          <MissingList missing={moment.missing} />
        </div>
      ))}
    </section>
  );
};
