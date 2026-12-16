import { resolveOverlays } from '../../app/ui/shared/timeline.mjs';
import { auditMotionVariety, extractEditMotionPlacements } from './motion-library.mjs';

// The engine reasons in playback order. Sources can repeat, and two distant
// source anchors can become adjacent on the finished timeline.
export function motionPlacements(edit, projectDir, index) {
  const overlays = resolveOverlays(edit).filter(o => !o.anchorCut).map(o => ({ ...o, at: { t: o.start } }));
  return extractEditMotionPlacements({ overlays }, { projectDir, index }).map(p =>
    p.template === 'products' && p.layer === 'over'
      ? { ...p, template: 'product-badge', family: 'badge', motion: 'slide-up' } : p);
}

export function motionIssues(edit, projectDir, index) {
  return auditMotionVariety(motionPlacements(edit, projectDir, index), index).issues;
}
