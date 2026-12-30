import { fetchClipEdit } from "../api/clipEdit";
import { fetchPlan, listClips } from "../api/clips";
import { Notice } from "../components/ui";
import { ClipEditor } from "../editor/ClipEditor";
import { browsePath, navigate } from "../lib/router";
import { useAsync } from "../lib/useAsync";

/**
 * `/clips/<id>/edit`: the clip editor for one clip of the Clip library.
 * Editing is a desktop job - a pointer and a wide screen - so on a phone
 * and in TV Mode the route says so instead of opening the editor.
 */
export const ClipEditorScreen = ({ id, phone, tv }: { id: string; phone: boolean; tv: boolean }) => {
  const backToClips = { label: "Back to Clips", onClick: () => navigate(browsePath({ kind: "clips" })) };
  const desktop = !phone && !tv;
  const { state, reload } = useAsync(`clip-edit:${id}:${desktop ? "load" : "skip"}`, async () => {
    if (!desktop) return null;
    const [listing, edit, plan] = await Promise.all([listClips(), fetchClipEdit(id), fetchPlan(id)]);
    return { clip: listing.clips.find((candidate) => candidate.id === id) ?? null, edit, plan };
  });

  if (!desktop) {
    return (
      <div className="screen screen-padded">
        <Notice
          icon="🖥️"
          title="Editing needs a computer"
          body="Drawing on a clip needs a mouse and a wide screen. Open this clip's editor on a computer; you can still watch your clips here."
          action={backToClips}
        />
      </div>
    );
  }
  if (state.status === "loading" || (state.status === "ready" && state.data === null)) {
    return <div className="screen ce-screen ce-loading" aria-busy="true" />;
  }
  if (state.status === "error") {
    return (
      <div className="screen screen-padded">
        <Notice icon="🎞️" title="Couldn't open the editor" body={state.message} action={{ label: "Try Again", onClick: reload }} />
      </div>
    );
  }
  const loaded = state.data!;
  if (loaded.clip === null) {
    return (
      <div className="screen screen-padded">
        <Notice icon="🎞️" title="This clip is gone" body="It is no longer in the Clip library." action={backToClips} />
      </div>
    );
  }
  return (
    <div className="screen ce-screen">
      <ClipEditor key={id} clip={loaded.clip} initial={loaded.edit} initialPlan={loaded.plan} />
    </div>
  );
};
