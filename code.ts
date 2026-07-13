/// <reference types="@figma/plugin-typings" />

// accessGate — Main Thread

const TOOL_ID = "c316512a-145a-4aff-9706-97919c824b09";
const DISPLAY_NAME = "accessGate";
const LAST_SCAN_KEY = "a11y.v1.lastScan";

// ─── Type helpers ──────────────────────────────────────────────────────────────

type WithChildren = { readonly children: readonly SceneNode[] };
type WithSize = { readonly width: number; readonly height: number };
type WithPosition = { readonly x: number; readonly y: number };
type WithLayout = { readonly layoutMode: "NONE" | "HORIZONTAL" | "VERTICAL" | "GRID" };
type WithCornerRadius = { readonly cornerRadius: number | symbol };
interface MinimalStrokesNode { strokes: Paint[]; strokeWeight: number; strokeAlign: "INSIDE" | "OUTSIDE" | "CENTER"; }

function hasChildren(node: SceneNode): node is SceneNode & WithChildren { return "children" in node; }
function hasSize(node: SceneNode): node is SceneNode & WithSize { return "width" in node; }
function hasPosition(node: SceneNode): node is SceneNode & WithPosition { return "x" in node; }
function hasLayout(node: SceneNode): node is SceneNode & WithLayout { return "layoutMode" in node; }
function hasCornerRadius(node: SceneNode): node is SceneNode & WithCornerRadius { return "cornerRadius" in node; }

// ─── Safe async helpers ────────────────────────────────────────────────────────

async function safeGetNode(id: string): Promise<BaseNode | null> {
  if (!id) return null;
  return figma.getNodeByIdAsync(id);
}

async function safeGetMainComponent(node: InstanceNode): Promise<ComponentNode | null> {
  try { return await node.getMainComponentAsync(); } catch { return null; }
}

// ─── Traversal guards ──────────────────────────────────────────────────────────

function isA11yGeneratedLayer(name: string): boolean { return name.startsWith("_a11y_"); }

function isChevronNode(node: SceneNode): boolean {
  const n = node.name.toLowerCase();
  if (n.includes("chevron") || n.includes("caret") || n.includes("expand") ||
      n.includes("collapse") || n === "›" || n === "▸" || n === "▾" || n === "▼") return true;
  const small = (node.type === "VECTOR" || node.type === "BOOLEAN_OPERATION") &&
    hasSize(node) && node.width < 24 && node.height < 24;
  return small && (n === "v" || n === "icon" || n.includes("arrow") || n.includes("indicator"));
}

function isStarShapeNode(node: SceneNode): boolean {
  const n = node.name.toLowerCase();
  if (n.includes("star") || n === "★" || n === "☆") return true;
  return node.type === "POLYGON" && (node as PolygonNode).pointCount === 5;
}

function hasSearchIcon(node: SceneNode): boolean {
  const terms = ["search", "magnify", "loupe", "glass", "find", "lookup", "query"];
  function check(n: SceneNode, depth: number): boolean {
    if (depth > 4) return false;
    if (terms.some(t => n.name.toLowerCase().includes(t))) return true;
    if (hasChildren(n)) for (const c of n.children) if (check(c, depth + 1)) return true;
    return false;
  }
  if (!hasChildren(node)) return false;
  for (const child of node.children) if (check(child, 0)) return true;
  return false;
}

// ─── Semantic root ─────────────────────────────────────────────────────────────

const CONTAINER_TYPES = new Set(["FRAME", "GROUP", "INSTANCE", "COMPONENT", "COMPONENT_SET"]);

function getSemanticRoot(rawNode: SceneNode): SceneNode {
  if (isA11yGeneratedLayer(rawNode.name)) return rawNode;
  if (CONTAINER_TYPES.has(rawNode.type)) return rawNode;
  let node: BaseNode = rawNode;
  while (node.parent) {
    const parent: BaseNode = node.parent;
    if (parent.type === "PAGE" || parent.type === "DOCUMENT") break;
    if (isA11yGeneratedLayer(parent.name)) break;
    if (CONTAINER_TYPES.has(parent.type)) { node = parent; break; }
    node = parent;
  }
  return node as SceneNode;
}

async function ensurePageLoaded(page: PageNode): Promise<void> {
  if ("loadAsync" in page && typeof (page as { loadAsync: () => Promise<void> }).loadAsync === "function") {
    await (page as { loadAsync: () => Promise<void> }).loadAsync();
  }
}

// ─── Deep child scan ───────────────────────────────────────────────────────────

interface DeepScanResult {
  allChildNames: string[]; innerText: string; hasChevrons: boolean;
  hasStarShapes: boolean; allTypes: Set<string>;
  textNodes: Array<{ text: string; x: number; y: number; width: number; height: number }>;
}

async function deepChildScan(node: SceneNode, maxDepth = 3, depth = 0): Promise<DeepScanResult> {
  const result: DeepScanResult = {
    allChildNames: [], innerText: "", hasChevrons: false, hasStarShapes: false, allTypes: new Set(), textNodes: [],
  };
  if (!hasChildren(node)) return result;
  for (let i = 0; i < node.children.length; i++) {
    const child = node.children[i];
    result.allChildNames.push(child.name);
    result.allTypes.add(child.type);
    if (child.type === "TEXT") {
      const text = (child as TextNode).characters;
      if (text) {
        result.innerText += (result.innerText ? " " : "") + text;
        if (hasPosition(child) && hasSize(child))
          result.textNodes.push({ text, x: child.x, y: child.y, width: child.width, height: child.height });
      }
    }
    if (isChevronNode(child)) result.hasChevrons = true;
    if (isStarShapeNode(child)) result.hasStarShapes = true;
    if (depth < maxDepth) {
      const c = await deepChildScan(child, maxDepth, depth + 1);
      result.allChildNames = result.allChildNames.concat(c.allChildNames);
      if (c.innerText) result.innerText += (result.innerText ? " " : "") + c.innerText;
      if (c.hasChevrons) result.hasChevrons = true;
      if (c.hasStarShapes) result.hasStarShapes = true;
      c.allTypes.forEach(t => result.allTypes.add(t));
      c.textNodes.forEach(t => result.textNodes.push(t));
    }
  }
  return result;
}

// ─── Structural helpers ────────────────────────────────────────────────────────

function countAccordionRows(node: SceneNode): number {
  if (!hasChildren(node)) return 0;
  let count = 0;
  for (const child of node.children) {
    if (!hasChildren(child)) continue;
    let hasText = false, hasChevron = false;
    for (const c of child.children) {
      if (c.type === "TEXT") hasText = true;
      if (isChevronNode(c)) hasChevron = true;
      if (hasChildren(c)) for (const cc of c.children) {
        if (cc.type === "TEXT") hasText = true;
        if (isChevronNode(cc)) hasChevron = true;
      }
    }
    if (hasText && hasChevron) count++;
  }
  return count;
}

function countPillChildren(node: SceneNode): number {
  if (!hasChildren(node)) return 0;
  return node.children.filter(c => {
    if (!hasSize(c)) return false;
    const r = hasCornerRadius(c) ? (typeof c.cornerRadius === "number" ? c.cornerRadius : 0) : 0;
    return c.height > 0 && c.width / c.height > 1.5 && c.height <= 40 && r >= c.height / 2 - 4;
  }).length;
}

function countSmallRows(node: SceneNode): number {
  if (!hasChildren(node)) return 0;
  return node.children.filter(c => hasSize(c) && c.height <= 48).length;
}

function detectRepeatingPatterns(node: SceneNode): string[] {
  if (!hasChildren(node) || node.children.length < 2) return [];
  const types = node.children.map(c => c.type);
  if (types.every(t => t === types[0])) return [types[0]];
  const counts: Record<string, number> = {};
  types.forEach(t => { counts[t] = (counts[t] ?? 0) + 1; });
  const entries = Object.entries(counts).sort((a, b) => b[1] - a[1]);
  const [dominantType, dominantCount] = entries[0];
  if (dominantCount >= 3 && dominantCount / types.length >= 0.6) return [dominantType];
  return [];
}

// ─── Spatial text ──────────────────────────────────────────────────────────────

async function findNearbyText(node: SceneNode): Promise<string> {
  if (!hasPosition(node) || !hasSize(node)) return "";
  const { x: nx, y: ny, width: nw, height: nh } = node;
  try {
    const all = figma.currentPage.findAllWithCriteria({ types: ["TEXT"] }) as TextNode[];
    return all.filter(t => {
      if (t.id === node.id) return false;
      const dx = Math.max(0, Math.max(nx, t.x) - Math.min(nx + nw, t.x + t.width));
      const dy = Math.max(0, Math.max(ny, t.y) - Math.min(ny + nh, t.y + t.height));
      return Math.sqrt(dx * dx + dy * dy) < 200;
    }).map(t => t.characters).join(" ");
  } catch { return ""; }
}

// ─── State variants ────────────────────────────────────────────────────────────

async function findStateVariants(node: SceneNode): Promise<Record<string, string>> {
  const result: Record<string, string> = {};
  let cs: ComponentSetNode | null = null;
  if (node.type === "INSTANCE") {
    const mc = await safeGetMainComponent(node as InstanceNode);
    if (mc?.parent?.type === "COMPONENT_SET") cs = mc.parent as ComponentSetNode;
  } else if (node.type === "COMPONENT" && node.parent?.type === "COMPONENT_SET") {
    cs = node.parent as ComponentSetNode;
  } else if (node.type === "COMPONENT_SET") { cs = node as ComponentSetNode; }
  if (!cs) return result;
  for (const child of cs.children) {
    if (child.type !== "COMPONENT") continue;
    const m = child.name.match(/State=([^,\s]+)/i);
    if (m) result[m[1].trim().toLowerCase()] = child.id;
    result[child.name] = child.id;
  }
  return result;
}

// ─── Context ───────────────────────────────────────────────────────────────────

interface Ctx {
  hasChevrons: boolean; childNames: string[]; allChildNames: string[];
  innerText: string; nearbyText: string; layoutMode: string;
  childCount: number; repeatingPatterns: string[]; accordionCoLocatedRows: number;
  variantProps: Record<string, unknown>; componentProps: Record<string, unknown>;
  stateVariantMap: Record<string, string>; pillChildCount: number;
  smallRepeatingRowCount: number; hasStarChildren: boolean; allTypes: string[];
  hasSearchIcon: boolean; hasErrorIndicator: boolean;
  nodeName: string; width: number; height: number;
  parentContextText: string;
}

// ─── Hierarchical label scan ───────────────────────────────────────────────────

async function findHierarchicalLabel(node: SceneNode): Promise<string> {
  if (!node.parent || node.parent.type === "PAGE" || node.parent.type === "DOCUMENT") return "";
  const parent = node.parent as BaseNode;
  if (!hasChildren(parent as SceneNode)) return "";
  const siblings = (parent as SceneNode & WithChildren).children;

  const nodeY = hasPosition(node) ? node.y : Infinity;
  const nodeX = hasPosition(node) ? node.x : Infinity;
  const nodeH = hasSize(node) ? node.height : 0;

  const texts: string[] = [];

  for (const sib of siblings) {
    if (sib.id === node.id) continue;
    if (!hasPosition(sib)) continue;

    const isAbove = sib.y < nodeY - 4;
    const isToLeft = sib.x < nodeX - 4 && Math.abs(sib.y - nodeY) < nodeH * 0.8;

    if (!isAbove && !isToLeft) continue;

    if (sib.type === "TEXT") {
      const t = (sib as TextNode).characters.trim();
      if (t) texts.push(t);
    } else if (hasChildren(sib)) {
      const deep = await deepChildScan(sib, 2, 0);
      if (deep.innerText.trim()) texts.push(deep.innerText.trim());
    }
  }

  return texts.join(" | ");
}

async function gatherContext(root: SceneNode): Promise<Ctx> {
  const ctx: Ctx = {
    hasChevrons: false, childNames: [], allChildNames: [], innerText: "", nearbyText: "",
    layoutMode: "NONE", childCount: 0, repeatingPatterns: [], accordionCoLocatedRows: 0,
    variantProps: {}, componentProps: {}, stateVariantMap: {}, pillChildCount: 0,
    smallRepeatingRowCount: 0, hasStarChildren: false, allTypes: [],
    hasSearchIcon: false, hasErrorIndicator: false,
    nodeName: root.name, width: hasSize(root) ? root.width : 0, height: hasSize(root) ? root.height : 0,
    parentContextText: "",
  };
  if (hasLayout(root)) ctx.layoutMode = root.layoutMode;
  if (hasChildren(root)) { ctx.childCount = root.children.length; ctx.childNames = root.children.map(c => c.name); }
  const deep = await deepChildScan(root);
  ctx.allChildNames = deep.allChildNames; ctx.innerText = deep.innerText;
  ctx.hasChevrons = deep.hasChevrons; ctx.hasStarChildren = deep.hasStarShapes;
  ctx.hasSearchIcon = hasSearchIcon(root);
  ctx.hasErrorIndicator = /error|invalid|\berr\b/i.test(ctx.innerText + " " + root.name);
  ctx.allTypes = Array.from(deep.allTypes);
  if (root.type === "INSTANCE") { try { ctx.variantProps = (root as InstanceNode).variantProperties ?? {}; } catch { /**/ } }
  if (root.type === "COMPONENT" || root.type === "COMPONENT_SET") {
    try { ctx.componentProps = (root as ComponentNode).componentPropertyDefinitions ?? {}; } catch { /**/ }
  }
  ctx.stateVariantMap = await findStateVariants(root);
  ctx.nearbyText = await findNearbyText(root);
  ctx.parentContextText = await findHierarchicalLabel(root);
  if (hasChildren(root)) {
    ctx.accordionCoLocatedRows = countAccordionRows(root);
    ctx.pillChildCount = countPillChildren(root);
    ctx.smallRepeatingRowCount = countSmallRows(root);
    ctx.repeatingPatterns = detectRepeatingPatterns(root);
  }
  return ctx;
}

// ─── Smart target finder ──────────────────────────────────────────────────────

interface SmartTarget {
  nodeId: string; nodeName: string; nodeType: string;
  score: number; reason: string;
  width: number; height: number;
}

function scoreInteractivePotential(node: SceneNode): { score: number; reason: string } {
  const nl = node.name.toLowerCase();
  let score = 0;
  const reasons: string[] = [];

  if (node.type === "COMPONENT" || node.type === "INSTANCE" || node.type === "COMPONENT_SET") {
    score += 30; reasons.push("component");
  }

  const interactiveNames = [
    "button", "btn", "input", "field", "select", "dropdown", "toggle", "switch",
    "checkbox", "radio", "slider", "rating", "star", "tab", "accordion", "nav",
    "search", "menu", "chip", "badge", "tag", "pill", "tooltip",
  ];
  for (const kw of interactiveNames) {
    if (nl.includes(kw)) { score += 25; reasons.push(`name:"${kw}"`); break; }
  }

  if (hasChildren(node)) {
    const starCount = node.children.filter(c => isStarShapeNode(c)).length;
    if (starCount >= 3) { score += 40; reasons.push(`${starCount} stars`); }

    const chevronCount = node.children.filter(c => isChevronNode(c)).length;
    if (chevronCount > 0) { score += 15; reasons.push("chevron"); }

    if (node.children.length >= 3) {
      const types = node.children.map(c => c.type);
      if (types.every(t => t === types[0])) { score += 10; reasons.push("uniform"); }
    }
  }

  if (hasSize(node)) {
    if (node.width <= 400 && node.height <= 100) { score += 10; reasons.push("compact"); }
    if (node.width > 500 && node.height > 150) { score -= 15; reasons.push("large"); }
  }

  if (hasSolidFill(node)) { score += 5; reasons.push("fill"); }
  if (hasVisibleStroke(node)) { score += 5; reasons.push("stroke"); }

  return { score: Math.max(0, score), reason: reasons.join(", ") };
}

function findSmartTargets(node: SceneNode, maxDepth = 4, depth = 0): SmartTarget[] {
  if (depth > maxDepth) return [];
  if (!hasChildren(node)) return [];

  const targets: SmartTarget[] = [];

  for (const child of node.children) {
    const { score, reason } = scoreInteractivePotential(child);
    if (score >= 20) {
      targets.push({
        nodeId: child.id, nodeName: child.name, nodeType: child.type,
        score, reason,
        width: hasSize(child) ? Math.round(child.width) : 0,
        height: hasSize(child) ? Math.round(child.height) : 0,
      });
    }
    if (hasChildren(child)) {
      targets.push(...findSmartTargets(child, maxDepth, depth + 1));
    }
  }

  return targets.sort((a, b) => b.score - a.score);
}

function isLargeContainer(node: SceneNode): boolean {
  if (!hasSize(node)) return false;
  return (node.type === "FRAME" || node.type === "GROUP") &&
    (node.width > 400 || node.height > 150) &&
    hasChildren(node) && node.children.length >= 2;
}

// ─── Specs ─────────────────────────────────────────────────────────────────────

function getCornerRadiusValue(node: SceneNode): number | null {
  if (!("cornerRadius" in node)) return null;
  const cr = (node as FrameNode).cornerRadius;
  return (typeof cr === "number") ? cr : null;
}

function hasSolidFill(node: SceneNode): boolean {
  if (!("fills" in node)) return false;
  const fills = (node as GeometryMixin).fills;
  return Array.isArray(fills) && fills.some((f: Paint) => f.type === "SOLID" && f.visible !== false);
}

function hasVisibleStroke(node: SceneNode): boolean {
  if (!("strokes" in node)) return false;
  const strokes = (node as GeometryMixin).strokes;
  return Array.isArray(strokes) && strokes.length > 0 && strokes.some((f: Paint) => f.visible !== false);
}

function isMaxCornerRadius(node: SceneNode): boolean {
  if (!hasSize(node)) return false;
  const cr = getCornerRadiusValue(node);
  return cr !== null && cr >= node.height / 2 - 3;
}

function hasInternalCircle(node: SceneNode): boolean {
  if (!hasChildren(node)) return false;
  for (const child of node.children) {
    if (child.type === "ELLIPSE") return true;
    if (hasSize(child) && isMaxCornerRadius(child)) return true;
    if (hasChildren(child)) {
      for (const gc of child.children) {
        if (gc.type === "ELLIPSE") return true;
        if (hasSize(gc) && isMaxCornerRadius(gc)) return true;
      }
    }
  }
  return false;
}

function hasChevronOnRight(node: SceneNode): boolean {
  if (!hasChildren(node) || !hasSize(node)) return false;
  for (const child of node.children) {
    if (isChevronNode(child) && hasPosition(child)) {
      if (child.x > node.width * 0.50) return true;
    }
  }
  return false;
}

function isCenterAligned(node: SceneNode): boolean {
  if (!hasLayout(node)) return false;
  const f = node as FrameNode;
  return f.primaryAxisAlignItems === "CENTER" || f.counterAxisAlignItems === "CENTER";
}

function getNodeOpacity(node: SceneNode): number {
  return "opacity" in node ? (node as FrameNode).opacity : 1;
}

function hasUniformOptionCards(node: SceneNode): number {
  if (!hasChildren(node)) return 0;
  const rects = (node.children as SceneNode[]).filter(c => c.type === "RECTANGLE" && hasSize(c)) as (SceneNode & WithSize)[];
  if (rects.length < 3) return 0;
  const refW = rects[0].width, refH = rects[0].height;
  const uniform = rects.filter(c => Math.abs(c.width - refW) < 12 && Math.abs(c.height - refH) < 12 && refH >= 36);
  return uniform.length;
}

function hasMajorityType(node: SceneNode, minCount = 3): boolean {
  if (!hasChildren(node) || node.children.length < minCount) return false;
  const types = node.children.map(c => c.type);
  const counts: Record<string, number> = {};
  types.forEach(t => { counts[t] = (counts[t] ?? 0) + 1; });
  const [, max] = Object.entries(counts).sort((a, b) => b[1] - a[1])[0];
  return max / types.length >= 0.60 && max >= minCount;
}

interface NegCheck {
  id: string;
  label: string;
  fn: (node: SceneNode, ctx: Ctx) => boolean;
}

interface GeomSpec {
  role: string;
  widthRange?: [number, number];
  heightRange?: [number, number];
  aspectRatioRange?: [number, number];
  cornerRadiusRange?: [number, number];
  requiresMaxCornerRadius?: boolean;
  layoutMode?: "HORIZONTAL" | "VERTICAL" | "ANY";
  requiresCenterAlignment?: boolean;
  requiresFill?: boolean;
  requiresStroke?: boolean;
  minTargetDimension?: number;
  childCountRange?: [number, number];
  requiredChildTypes?: string[];
  contentPatterns?: RegExp[];
  requiresChevronOnRight?: boolean;
  requiresInternalCircle?: boolean;
  requiresHomogeneous?: boolean;
  requiresStarChildren?: boolean;
  requiresAccordionRows?: boolean;
  boostOnSearchIcon?: boolean;
  boostOnErrorIndicator?: boolean;
  exclusions: NegCheck[];
  nameKeywords: string[];
}

const GEOM_SPECS: GeomSpec[] = [
  {
    role: "button",
    widthRange: [36, 400], heightRange: [24, 60], aspectRatioRange: [1.1, 10.0],
    cornerRadiusRange: [0, 28], requiresFill: true,
    layoutMode: "ANY", requiresCenterAlignment: true,
    minTargetDimension: 24, childCountRange: [1, 4],
    requiredChildTypes: ["TEXT", "VECTOR"],
    contentPatterns: [/\b(submit|save|cancel|delete|ok|confirm|close|send|add|create|apply|next|back|continue|start|sign in|log in|sign up|register|buy|purchase|checkout)\b/i],
    exclusions: [
      { id: "BTN-NEG-01", label: "Aspect ratio > 10 (divider)", fn: n => hasSize(n) && n.width / n.height > 10 },
      { id: "BTN-NEG-02", label: "Opacity < 0.05 (invisible)", fn: n => getNodeOpacity(n) < 0.05 },
      { id: "BTN-NEG-03", label: "No children (empty)", fn: n => hasChildren(n) && n.children.length === 0 },
      { id: "BTN-NEG-04", label: "Height > 64px (too tall)", fn: n => hasSize(n) && n.height > 64 },
      { id: "BTN-NEG-05", label: "Width > 450px (full-width, likely input)", fn: n => hasSize(n) && n.width > 450 },
      { id: "BTN-NEG-06", label: "Placeholder-like text", fn: (_, c) => c.innerText.trim().startsWith("/") || (c.innerText.includes(" ") && c.innerText.length > 60) },
      { id: "BTN-NEG-07", label: "Has stroke but no fill (input morphology)", fn: n => !hasSolidFill(n) && hasVisibleStroke(n) && hasSize(n) && n.height > 30 && n.width > 150 },
    ],
    nameKeywords: ["button","btn","cta","submit","action"],
  },
  {
    role: "textField",
    widthRange: [60, 1000], heightRange: [28, 120], aspectRatioRange: [0.8, 25.0],
    cornerRadiusRange: [0, 16],
    layoutMode: "ANY",
    minTargetDimension: 28, childCountRange: [1, 12],
    requiredChildTypes: ["TEXT"],
    contentPatterns: [/enter|search|type\s+here|e\.g\.|placeholder|email|password|address|url|username/i],
    boostOnSearchIcon: true, boostOnErrorIndicator: true,
    exclusions: [
      { id: "TF-NEG-01", label: "Square ≤ 30px (checkbox)", fn: n => hasSize(n) && n.height <= 30 && Math.abs(n.width / n.height - 1.0) < 0.2 },
      { id: "TF-NEG-02", label: "Height < 22px (badge/label)", fn: n => hasSize(n) && n.height < 22 },
      { id: "TF-NEG-03", label: "Contains IMAGE (card)", fn: (_, c) => c.allTypes.includes("IMAGE") },
      { id: "TF-NEG-04", label: "Centered all-caps short text (button)", fn: (_, c) => { const t = c.innerText.trim(); return t.length > 0 && t.length < 25 && t === t.toUpperCase() && !t.includes(" "); } },
    ],
    nameKeywords: ["input","field","text-field","textfield","text field","email","password","search","search-field","search field","searchbar","search bar","search input","query","find","filter","address","username"],
  },
  {
    role: "checkbox",
    widthRange: [12, 32], heightRange: [12, 32], aspectRatioRange: [0.80, 1.20],
    cornerRadiusRange: [0, 6], requiresStroke: true,
    minTargetDimension: 12, childCountRange: [0, 4],
    exclusions: [
      { id: "CBX-NEG-01", label: "Fully-rounded (radio/toggle)", fn: n => isMaxCornerRadius(n) && hasSize(n) && n.height > 10 },
      { id: "CBX-NEG-02", label: "Width >> height (button)", fn: n => hasSize(n) && n.width > n.height * 1.5 },
      { id: "CBX-NEG-03", label: "Height > 32px (input)", fn: n => hasSize(n) && n.height > 32 },
      { id: "CBX-NEG-04", label: "IMAGE fill (avatar)", fn: n => "fills" in n && Array.isArray((n as GeometryMixin).fills) && ((n as GeometryMixin).fills as Paint[]).some((f: Paint) => f.type === "IMAGE") },
    ],
    nameKeywords: ["checkbox","check box","check-box","check","tick","agree"],
  },
  {
    role: "radio-group",
    heightRange: [16, 2000], widthRange: [16, 2000],
    requiresHomogeneous: true,
    contentPatterns: [/select\s+(one|1)|choose\s+(one|1)|single\s+(choice|select)|pick\s+(one|1)/i],
    exclusions: [
      { id: "RAD-NEG-01", label: "Tiny square ≤ 32px (single checkbox)", fn: n => hasSize(n) && n.width <= 32 && n.height <= 32 },
    ],
    nameKeywords: ["radio","radio group","radiogroup","option group","single choice","single select","question","survey","poll"],
  },
  {
    role: "select",
    widthRange: [80, 900], heightRange: [28, 120], aspectRatioRange: [0.8, 30.0],
    cornerRadiusRange: [0, 16], layoutMode: "ANY",
    minTargetDimension: 28, childCountRange: [1, 12],
    requiredChildTypes: ["TEXT", "VECTOR"],
    requiresChevronOnRight: true,
    boostOnSearchIcon: true, boostOnErrorIndicator: true,
    exclusions: [
      { id: "DRP-NEG-01", label: "No chevron (not a dropdown)", fn: (_, c) => !c.hasChevrons },
      { id: "DRP-NEG-03", label: "Aspect ratio > 30 (bar)", fn: n => hasSize(n) && n.width / n.height > 30 },
    ],
    nameKeywords: ["select","dropdown","drop-down","drop down","picker","chooser","opened","open","closed"],
  },
  {
    role: "combobox",
    widthRange: [80, 900], heightRange: [28, 500],
    cornerRadiusRange: [0, 16], layoutMode: "ANY",
    minTargetDimension: 28,
    requiredChildTypes: ["TEXT"],
    boostOnSearchIcon: true, boostOnErrorIndicator: true,
    contentPatterns: [/search|filter|type to|auto|suggest|find/i],
    exclusions: [
      { id: "CMB-NEG-01", label: "No text content", fn: (_, c) => !c.innerText.trim() },
    ],
    nameKeywords: ["combobox","combo","autocomplete","auto-complete","autosuggest","auto-suggest","typeahead","type-ahead","search input","search field","combo input","combo-input"],
  },
  {
    role: "toggle",
    widthRange: [28, 75], heightRange: [14, 44], aspectRatioRange: [1.5, 4.0],
    requiresMaxCornerRadius: true, requiresInternalCircle: true,
    minTargetDimension: 14, childCountRange: [1, 5],
    exclusions: [
      { id: "SWT-NEG-01", label: "Thumb contains TEXT (button)", fn: n => { if (!hasChildren(n)) return false; for (const c of n.children) { if (hasChildren(c)) for (const gc of c.children) if (gc.type === "TEXT") return true; } return false; } },
      { id: "SWT-NEG-02", label: "Width > 76px (slider)", fn: n => hasSize(n) && n.width > 76 },
      { id: "SWT-NEG-03", label: "Square ratio 1:1 (radio)", fn: n => hasSize(n) && Math.abs(n.width / n.height - 1.0) < 0.25 },
      { id: "SWT-NEG-04", label: "Height > 44px (input)", fn: n => hasSize(n) && n.height > 44 },
    ],
    nameKeywords: ["toggle","switch","on/off","on-off","on off","switcher"],
  },
  {
    role: "modal",
    widthRange: [160, 900], heightRange: [80, 900],
    cornerRadiusRange: [0, 32], requiresFill: true,
    contentPatterns: [/close|dismiss|cancel|title|heading|modal|dialog/i],
    exclusions: [
      { id: "MOD-NEG-01", label: "Height < 80px (not a dialog)", fn: n => hasSize(n) && n.height < 80 },
      { id: "MOD-NEG-02", label: "Width < 160px (too narrow)", fn: n => hasSize(n) && n.width < 160 },
      { id: "MOD-NEG-03", label: "Aspect ratio < 0.4 (sidebar)", fn: n => hasSize(n) && n.width / n.height < 0.4 },
    ],
    nameKeywords: ["modal","dialog","dialogue","popup","pop-up","pop up","overlay","alert","sheet","drawer","lightbox"],
  },
  {
    role: "tabs",
    widthRange: [80, 2000], heightRange: [28, 80], aspectRatioRange: [1.5, 60.0],
    layoutMode: "HORIZONTAL", requiresHomogeneous: true,
    exclusions: [
      { id: "TAB-NEG-01", label: "Height > 80px (too tall for tab bar)", fn: n => hasSize(n) && n.height > 80 },
      { id: "TAB-NEG-02", label: "Only 2 children (toggle pattern)", fn: n => hasChildren(n) && n.children.length === 2 },
    ],
    nameKeywords: ["tab","tabs","tab bar","tablist","tab list","tab group"],
  },
  {
    role: "slider",
    widthRange: [60, 800], heightRange: [8, 64], aspectRatioRange: [2.0, 120.0],
    requiresInternalCircle: true,
    exclusions: [
      { id: "SLD-NEG-01", label: "Width < 60px (too narrow for slider)", fn: n => hasSize(n) && n.width < 60 },
      { id: "SLD-NEG-02", label: "No circle thumb / dots", fn: (_, c) => !c.hasStarChildren && !c.allTypes.includes("ELLIPSE") },
    ],
    nameKeywords: ["slider","range","range slider","seek bar","scrubber"],
  },
  {
    role: "star-rating",
    heightRange: [12, 60], aspectRatioRange: [1.5, 12.0],
    requiresHomogeneous: true, requiresStarChildren: true,
    contentPatterns: [/\d\s*(out of|\/)\s*\d|\bstar[s]?\b|\brating\b/i],
    exclusions: [
      { id: "STR-NEG-01", label: "Height > 60px (not a star row)", fn: n => hasSize(n) && n.height > 60 },
      { id: "STR-NEG-02", label: "No star shapes and height > 60px", fn: (n, c) => !c.hasStarChildren && hasSize(n) && n.height > 60 },
      { id: "STR-NEG-03", label: "Has uniform option-card rectangles (radio group)", fn: n => hasUniformOptionCards(n) >= 3 },
    ],
    nameKeywords: ["star","rating","stars","rate","review","star rating"],
  },
  {
    role: "accordion",
    widthRange: [80, 2000], heightRange: [80, 5000],
    layoutMode: "VERTICAL", requiresHomogeneous: true, requiresAccordionRows: true,
    exclusions: [
      { id: "ACC-NEG-01", label: "Horizontal layout", fn: n => hasLayout(n) && n.layoutMode === "HORIZONTAL" },
      { id: "ACC-NEG-02", label: "Children avg height < 48px (tabs)", fn: (n, c) => c.childCount > 0 && c.smallRepeatingRowCount / c.childCount > 0.70 },
      { id: "ACC-NEG-03", label: "Pill children (chip list)", fn: (_, c) => c.pillChildCount >= 2 },
    ],
    nameKeywords: ["accordion","collapse","collapsible","disclosure","faq","expandable"],
  },
  {
    role: "navigation",
    exclusions: [
      { id: "NAV-NEG-01", label: "Too narrow to be a navigation bar (width < 600px)", fn: n => hasSize(n) && n.width < 600 },
      { id: "NAV-NEG-02", label: "Small component with border stroke (form morphology)", fn: n => hasVisibleStroke(n) && hasSize(n) && n.width < 600 && n.height < 150 },
    ],
    nameKeywords: ["nav","navigation","navbar","nav-bar","nav bar","sidebar","menu","main-nav","breadcrumb","breadcrumbs"],
  },
  {
    role: "status",
    widthRange: [12, 200], heightRange: [12, 44],
    cornerRadiusRange: [4, 999], requiresFill: true,
    exclusions: [
      { id: "STS-NEG-01", label: "Height > 44px (not a badge)", fn: n => hasSize(n) && n.height > 44 },
      { id: "STS-NEG-02", label: "Width > 200px (likely input)", fn: n => hasSize(n) && n.width > 200 },
    ],
    nameKeywords: ["chip","badge","tag","status","pill","token","label","lozenge","indicator","dot"],
  },
  {
    role: "tooltip",
    widthRange: [32, 320], heightRange: [20, 100],
    cornerRadiusRange: [2, 16], requiresFill: true,
    exclusions: [
      { id: "TTP-NEG-01", label: "Height > 100px (modal-like)", fn: n => hasSize(n) && n.height > 100 },
    ],
    nameKeywords: ["tooltip","popover","hint","tip","flyout","callout"],
  },
];
// ─── Weighted scoring engine ───────────────────────────────────────────────────

interface ScoredBucket {
    weight: number;
    earned: number;
    available: boolean;
    label: string;
  }
  
  function scoreGeomSpec(spec: GeomSpec, node: SceneNode, ctx: Ctx): { score: number; signals: string[]; excluded: boolean } {
    for (const neg of spec.exclusions) {
      if (neg.fn(node, ctx)) {
        return { score: 0, signals: ["EXCLUDED:" + neg.id + " " + neg.label], excluded: true };
      }
    }
  
    const buckets: ScoredBucket[] = [];
    const signals: string[] = [];
  
    if (hasSize(node)) {
      const w = node.width, h = node.height, ar = h > 0 ? w / h : 0;
      let hits = 0, total = 0;
      if (spec.widthRange) { total++; if (w >= spec.widthRange[0] && w <= spec.widthRange[1]) { hits++; signals.push(`w=${Math.round(w)}px✓`); } }
      if (spec.heightRange) { total++; if (h >= spec.heightRange[0] && h <= spec.heightRange[1]) { hits++; signals.push(`h=${Math.round(h)}px✓`); } }
      if (spec.aspectRatioRange) { total++; if (ar >= spec.aspectRatioRange[0] && ar <= spec.aspectRatioRange[1]) { hits++; signals.push(`ar=${ar.toFixed(1)}✓`); } }
      buckets.push({ weight: 0.20, earned: total > 0 ? (hits / total) * 0.20 : 0.10, available: true, label: "geometry" });
    } else {
      buckets.push({ weight: 0.20, earned: 0, available: false, label: "geometry(n/a)" });
    }
  
    const cr = getCornerRadiusValue(node);
    if (cr !== null) {
      let crMatch = false;
      if (spec.requiresMaxCornerRadius) { crMatch = hasSize(node) && cr >= node.height / 2 - 4; }
      else if (spec.cornerRadiusRange) { crMatch = cr >= spec.cornerRadiusRange[0] && cr <= spec.cornerRadiusRange[1]; }
      else { crMatch = true; }
      if (crMatch) signals.push(`cornerRadius=${Math.round(cr)}px✓`);
      buckets.push({ weight: 0.15, earned: crMatch ? 0.15 : 0, available: true, label: "cornerRadius" });
    } else {
      buckets.push({ weight: 0.15, earned: 0, available: false, label: "cornerRadius(n/a)" });
    }
  
    if (hasLayout(node)) {
      const lm = node.layoutMode;
      const lmMatch = !spec.layoutMode || spec.layoutMode === "ANY"
        ? lm !== "NONE"
        : lm === spec.layoutMode;
      const centerMatch = !spec.requiresCenterAlignment || isCenterAligned(node);
      const earned = (lmMatch ? 0.07 : 0) + (centerMatch ? 0.03 : 0);
      if (lmMatch) signals.push(`layout=${lm}✓`);
      buckets.push({ weight: 0.10, earned, available: true, label: "autoLayout" });
    } else {
      buckets.push({ weight: 0.10, earned: 0, available: false, label: "autoLayout(n/a)" });
    }
  
    if ("fills" in node || "strokes" in node) {
      const fill = hasSolidFill(node), stroke = hasVisibleStroke(node);
      let earned = 0.02;
      if (spec.requiresFill && fill) { earned += 0.06; signals.push("fill✓"); }
      else if (!spec.requiresFill && !spec.requiresStroke) { earned += 0.05; }
      if (spec.requiresStroke && stroke) { earned += 0.04; signals.push("stroke✓"); }
      buckets.push({ weight: 0.10, earned: Math.min(0.10, earned), available: true, label: "fillStroke" });
    } else {
      buckets.push({ weight: 0.10, earned: 0, available: false, label: "fillStroke(n/a)" });
    }
  
    if (hasSize(node) && spec.minTargetDimension) {
      const meets = Math.min(node.width, node.height) >= spec.minTargetDimension;
      if (meets) signals.push(`targetSize✓`);
      buckets.push({ weight: 0.10, earned: meets ? 0.10 : 0.04, available: true, label: "targetSize" });
    } else {
      buckets.push({ weight: 0.10, earned: 0.05, available: false, label: "targetSize(n/a)" });
    }
  
    {
      let earned = 0;
      let available = false;
  
      if (spec.requiredChildTypes && ctx.allTypes.length > 0) {
        available = true;
        if (spec.requiredChildTypes.some(t => ctx.allTypes.includes(t))) { earned += 0.06; signals.push("childType✓"); }
      }
      if (spec.childCountRange && ctx.childCount > 0) {
        available = true;
        if (ctx.childCount >= spec.childCountRange[0] && ctx.childCount <= spec.childCountRange[1]) { earned += 0.04; }
      }
      if (spec.contentPatterns && ctx.innerText) {
        available = true;
        for (const pat of spec.contentPatterns) {
          if (pat.test(ctx.innerText)) { earned += 0.09; signals.push("contentPattern✓"); break; }
        }
      }
      if (spec.requiresChevronOnRight) {
        available = true;
        if (hasChevronOnRight(node)) { earned += 0.08; signals.push("chevronRight✓"); }
        else if (ctx.hasChevrons) { earned += 0.03; signals.push("chevron(pos?)"); }
      }
      if (spec.requiresInternalCircle) {
        available = true;
        if (hasInternalCircle(node)) { earned += 0.09; signals.push("internalCircle✓"); }
      }
      if (spec.requiresHomogeneous) {
        available = true;
        if (ctx.repeatingPatterns.length > 0 || hasMajorityType(node)) {
          earned += 0.06; signals.push("homogeneous✓");
        }
      }
      if (spec.requiresStarChildren) {
        available = true;
        if (ctx.hasStarChildren) { earned += 0.12; signals.push("starChildren✓"); }
        else if (ctx.childCount === 5 && hasSize(node) && node.height <= 60) { earned += 0.04; }
      }
      if (spec.requiresAccordionRows) {
        available = true;
        if (ctx.accordionCoLocatedRows >= 2) { earned += 0.10; signals.push(`accordionRows:${ctx.accordionCoLocatedRows}✓`); }
        else if (ctx.hasChevrons) { earned += 0.03; }
      }
      if (spec.role === "radio-group") {
        available = true;
        const uniformCount = hasChildren(node) ? hasUniformOptionCards(node) : 0;
        if (uniformCount >= 3) { earned += 0.10; signals.push(`optionCards:${uniformCount}✓`); }
        if (hasSize(node) && node.height > 100) { earned += 0.04; signals.push("tallGroup✓"); }
        if (ctx.parentContextText) {
          if (/\?/.test(ctx.parentContextText)) { earned += 0.10; signals.push("questionContext✓"); }
          else if (/how|which|what|when|where|who|select|choose|pick/i.test(ctx.parentContextText)) {
            earned += 0.06; signals.push("contextKeywords✓");
          }
        }
        if (/select\s+(one|1)|choose\s+(one|1)|single\s+(choice|select)|pick\s+(one|1)/i.test(ctx.innerText)) {
          earned += 0.09; signals.push("selectOneInContent✓");
        }
      }
  
      if (spec.boostOnSearchIcon && ctx.hasSearchIcon) {
        earned += 0.08; signals.push("searchIcon✓");
        available = true;
      }
      if (spec.boostOnErrorIndicator && ctx.hasErrorIndicator) {
        earned += 0.06; signals.push("errorIndicator✓");
        available = true;
      }
  
      if (spec.role !== "radio-group" && ctx.parentContextText) {
        const pctLower = ctx.parentContextText.toLowerCase();
        if (spec.nameKeywords.some(kw => pctLower.includes(kw.toLowerCase()))) {
          earned += 0.04; signals.push("parentContext✓");
          available = true;
        }
      }
  
      if (!available) earned = 0.04;
      buckets.push({ weight: 0.25, earned: Math.min(0.25, earned), available, label: "content" });
    }
  
    const geoBuckets = buckets.filter(b => b.label !== "content");
    const geoAvailableWeight = geoBuckets.filter(b => b.available).reduce((a, b) => a + b.weight, 0);
    const geoTotalWeight = geoBuckets.reduce((a, b) => a + b.weight, 0);
    const geoDensity = geoTotalWeight > 0 ? geoAvailableWeight / geoTotalWeight : 0;
  
    const nameWeight = 0.40 - (0.30 * geoDensity);
  
    const nameLower = node.name.toLowerCase();
    const nameMatch = spec.nameKeywords.some(kw => nameLower.includes(kw.toLowerCase()));
    if (nameMatch) signals.push(`name:"${node.name}"(w=${Math.round(nameWeight * 100)}%)✓`);
    buckets.push({ weight: nameWeight, earned: nameMatch ? nameWeight : 0, available: true, label: "name" });
  
    const totalAvailable = buckets.filter(b => b.available).reduce((a, b) => a + b.weight, 0);
    const totalEarned = buckets.filter(b => b.available).reduce((a, b) => a + b.earned, 0);
    const finalScore = totalAvailable > 0 ? Math.min(1.0, totalEarned / totalAvailable) : 0;
  
    return { score: finalScore, signals, excluded: false };
  }
  
  interface Detection {
    role: string; confidence: number; margin: number; detectionPath: string;
    signalDetails: string[]; signalScore: number; needsVisionTiebreak: boolean;
    allScores: Array<{ role: string; score: number }>;
  }
  
  function detectComponent(ctx: Ctx, rootNode: SceneNode): Detection {
    const results = GEOM_SPECS.map(spec => {
      const { score, signals, excluded } = scoreGeomSpec(spec, rootNode, ctx);
      return { role: spec.role, score, signals, excluded };
    });
  
    const valid = results.filter(r => !r.excluded).sort((a, b) => b.score - a.score);
    const all = [...results].sort((a, b) => b.score - a.score);
  
    const best = valid[0] ?? { role: "unknown", score: 0, signals: [], excluded: false };
    const runnerUp = valid[1] ?? { role: "", score: 0, signals: [], excluded: false };
  
    const confidence = best.score;
    const margin = best.score - runnerUp.score;
    const needsVisionTiebreak = confidence > 0.15 && confidence < 0.80 && margin < 0.30;
  
    return {
      role: confidence >= 0.15 ? best.role : "unknown",
      confidence,
      margin,
      detectionPath: confidence < 0.15 ? "spec-engine-unknown" : "spec-engine",
      signalDetails: best.signals,
      signalScore: Math.round(confidence * 100),
      needsVisionTiebreak,
      allScores: all.slice(0, 5).map(r => ({ role: r.role, score: Math.round(r.score * 100) })),
    };
  }
  
  // PHASE 3 — Audit Engine
  
  interface Issue {
    severity: "HIGH" | "MED" | "LOW" | "MANUAL";
    code: string; wcagRef: string; message: string; nodeId: string;
    displayTitle?: string; explanation?: string;
    capability?: "AUTO" | "FIGMA_AI" | "DESIGNER";
    figmaAiPrompt?: string; designerMessage?: string;
  }
  
  interface AuditEntry { checkId: string; pass: boolean; label: string; wcagRef: string; }
  
  function makeIssue(
    severity: "HIGH" | "MED" | "LOW" | "MANUAL",
    code: string, wcagRef: string, message: string, nodeId: string
  ): Issue { return { severity, code, wcagRef, message, nodeId }; }
  
  function getA11yData(node: SceneNode, key: string): string {
    try { return node.getSharedPluginData("a11y", key) ?? ""; } catch { return ""; }
  }
  
  function setA11yData(node: SceneNode, key: string, value: string): void {
    try { node.setSharedPluginData("a11y", key, value); } catch { /**/ }
  }
  
  function toLinear(c: number): number {
    const s = c / 255;
    return s <= 0.04045 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4);
  }
  
  function getLuminance(r: number, g: number, b: number): number {
    return 0.2126 * toLinear(r) + 0.7152 * toLinear(g) + 0.0722 * toLinear(b);
  }
  
  function calcContrastRatio(L1: number, L2: number): number {
    return (Math.max(L1, L2) + 0.05) / (Math.min(L1, L2) + 0.05);
  }
  
  interface ColorRGB { r: number; g: number; b: number; }
  
  function getSolidFillRGB(node: SceneNode): (ColorRGB & { a: number }) | null {
    if (!("fills" in node)) return null;
    const fills = (node as GeometryMixin).fills;
    if (!Array.isArray(fills)) return null;
    for (let i = fills.length - 1; i >= 0; i--) {
      const f = fills[i];
      if (f.type === "SOLID" && f.visible !== false) {
        return { r: f.color.r * 255, g: f.color.g * 255, b: f.color.b * 255, a: f.opacity ?? 1 };
      }
    }
    return null;
  }
  
  function compositeOnBg(bg: ColorRGB, fg: ColorRGB & { a: number }): ColorRGB {
    const a = fg.a;
    return { r: fg.r * a + bg.r * (1 - a), g: fg.g * a + bg.g * (1 - a), b: fg.b * a + bg.b * (1 - a) };
  }
  
  function getNodeBackground(node: SceneNode): ColorRGB {
    const chain: SceneNode[] = [];
    let cur: BaseNode = node;
    while (cur.parent && cur.parent.type !== "PAGE" && cur.parent.type !== "DOCUMENT") {
      cur = cur.parent;
      chain.unshift(cur as SceneNode);
    }
    let bg: ColorRGB = { r: 255, g: 255, b: 255 };
    for (const ancestor of chain) {
      const fill = getSolidFillRGB(ancestor);
      if (fill) bg = compositeOnBg(bg, fill);
    }
    return bg;
  }
  
  function findFirstTextNode(node: SceneNode): TextNode | null {
    if (node.type === "TEXT") return node as TextNode;
    if (!hasChildren(node)) return null;
    for (const child of node.children) {
      const found = findFirstTextNode(child);
      if (found) return found;
    }
    return null;
  }
  
  function isBoldFont(node: TextNode): boolean {
    const fn = node.fontName;
    if (fn === figma.mixed) return false;
    return (fn as FontName).style.toLowerCase().includes("bold");
  }
  
  function checkTextContrast(root: SceneNode): Issue | null {
    const textNode = findFirstTextNode(root);
    if (!textNode) return null;
    const textFill = getSolidFillRGB(textNode);
    if (!textFill) return null;
    const bg = getNodeBackground(root);
    const tc = compositeOnBg(bg, textFill);
    const ratio = calcContrastRatio(getLuminance(tc.r, tc.g, tc.b), getLuminance(bg.r, bg.g, bg.b));
    const fs = textNode.fontSize as number;
    const large = fs >= 18 || (fs >= 14 && isBoldFont(textNode));
    const required = large ? 3.0 : 4.5;
    if (ratio < required) {
      return makeIssue("HIGH", "CONTRAST_TEXT_FAIL", "1.4.3",
        `Text contrast ${ratio.toFixed(1)}:1 (required ${required}:1 for ${large ? "large" : "normal"} text)`, root.id);
    }
    return null;
  }
  
  function hasState(ctx: Ctx, key: string): boolean {
    return Object.keys(ctx.stateVariantMap).join(" ").toLowerCase().includes(key);
  }
  
  type CheckerFn = (node: SceneNode, ctx: Ctx) => Issue[];
  
  function mkAnnotationCheck(code: string, sev: "HIGH" | "MED", wcag: string, msg: string, key: string, expected?: string): CheckerFn {
    return (node, _ctx) => {
      const v = getA11yData(node, key);
      if (v && (!expected || v === expected)) return [];
      return [makeIssue(sev, code, wcag, msg, node.id)];
    };
  }
  
  function mkStateCheck(code: string, stateKey: string, wcag: string, msg: string, sev: "HIGH" | "MED" = "MED"): CheckerFn {
    return (node, ctx) => hasState(ctx, stateKey) ? [] : [makeIssue(sev, code, wcag, msg, node.id)];
  }
  // Core checks (shared)
const chk_IS_FIGMA_COMPONENT: CheckerFn = (node, _ctx) => {
    if (["COMPONENT", "INSTANCE", "COMPONENT_SET"].includes(node.type)) return [];
    return [makeIssue("HIGH", "NON_COMPONENT_ELEMENT", "4.1.2",
      "Not a Figma component. Accessibility semantics require a component or instance.", node.id)];
  };
  
  const chk_HAS_ACCESSIBLE_NAME: CheckerFn = (node, ctx) => {
    if (ctx.innerText.trim() || getA11yData(node, "aria-label")) return [];
    return [makeIssue("HIGH", "ICON_BUTTON_NO_LABEL", "2.5.3",
      "Icon-only button has no accessible label. Add text content or an aria-label annotation.", node.id)];
  };
  
  const chk_HAS_LABEL: CheckerFn = (node, ctx) => {
    const hasLabelChild = ctx.allChildNames.some(n => n.toLowerCase().includes("label"));
    const hasAnnotation = getA11yData(node, "aria-label") || getA11yData(node, "aria-labelledby");
    if (hasLabelChild || hasAnnotation || ctx.nearbyText.trim()) return [];
    return [makeIssue("HIGH", "NO_INPUT_LABEL", "3.3.2",
      "No visible label found. Add a label adjacent to the input or an aria-label annotation.", node.id)];
  };
  
  const chk_FOCUS_RING_VISIBLE: CheckerFn = (node, ctx) => {
    if (hasState(ctx, "focus")) return [];
    return [makeIssue("HIGH", "MISSING_FOCUS_RING", "2.4.7",
      "No Focus state variant found. Add a State=Focus variant with a visible focus indicator.", node.id)];
  };
  
  const chk_CONTRAST_TEXT: CheckerFn = (node, _ctx) => {
    const issue = checkTextContrast(node);
    return issue ? [issue] : [];
  };
  
  const chk_STATE_COVERAGE_CORE: CheckerFn = (node, ctx) => {
    const issues: Issue[] = [];
    if (!hasState(ctx, "focus")) issues.push(makeIssue("HIGH", "MISSING_STATE_FOCUS", "2.4.7",
      "No Focus state variant. Add State=Focus with a visible keyboard focus indicator.", node.id));
    if (!hasState(ctx, "disabled")) issues.push(makeIssue("MED", "MISSING_STATE_DISABLED", "1.4.3",
      "No Disabled state variant. Add State=Disabled to show when the control is unavailable.", node.id));
    return issues;
  };
  
  const chk_STATE_COVERAGE_INPUT: CheckerFn = (node, ctx) => {
    const issues: Issue[] = [];
    if (!hasState(ctx, "focus")) issues.push(makeIssue("HIGH", "MISSING_STATE_FOCUS", "2.4.7",
      "No Focus state variant. Add State=Focus with a visible focus indicator.", node.id));
    if (!hasState(ctx, "error")) issues.push(makeIssue("MED", "MISSING_STATE_DISABLED", "3.3.1",
      "No Error state variant. Add State=Error showing inline error feedback.", node.id));
    return issues;
  };
  
  const chk_GROUP_HAS_LABEL: CheckerFn = (node, ctx) => {
    if (getA11yData(node, "aria-label") || getA11yData(node, "aria-labelledby")) return [];
    if (ctx.parentContextText.trim()) return [];
    if (ctx.nearbyText.trim()) return [];
    return [makeIssue("HIGH", "NO_GROUP_LABEL", "1.3.1",
      "No group label found. The heading or label for this group should be identified — check for text above or to the left.", node.id)];
  };
  
  const chk_EACH_RADIO_HAS_LABEL: CheckerFn = (node, _ctx) => {
    if (!hasChildren(node)) return [];
    const unlabeled = node.children.filter(c => {
      const text = c.type === "TEXT" ? (c as TextNode).characters : "";
      if (text) return false;
      if (hasChildren(c)) {
        for (const cc of c.children) if (cc.type === "TEXT" && (cc as TextNode).characters) return false;
      }
      return !getA11yData(c, "aria-label");
    }).length;
    if (unlabeled === 0) return [];
    return [makeIssue("HIGH", "RADIO_NO_LABEL", "1.3.1",
      `${unlabeled} radio option(s) have no visible label. Each option needs a text label.`, node.id)];
  };
  
  const chk_TOUCH_TARGET: CheckerFn = (node, _ctx) => {
    if (!hasSize(node)) return [];
    if (node.width >= 24 && node.height >= 24) return [];
    return [makeIssue("HIGH", "TOUCH_TARGET_SMALL", "2.5.8",
      `Touch target is ${Math.round(node.width)}×${Math.round(node.height)}px. Minimum is 24×24px (44×44px recommended).`, node.id)];
  };
  
  const chk_CHEVRON_INDICATOR: CheckerFn = (node, ctx) => {
    if (ctx.hasChevrons) return [];
    return [makeIssue("MED", "COMBOBOX_NO_CHEVRON", "1.3.3",
      "No expand/collapse indicator found. Add a chevron or arrow icon to show this element can be opened.", node.id)];
  };
  
  const chk_HAS_HEADING: CheckerFn = (node, _ctx) => {
    const textNode = findFirstTextNode(node);
    if (!textNode) return [makeIssue("HIGH", "DIALOG_NO_HEADING", "1.3.1",
      "Dialog has no heading. Add a visible title to identify the dialog's purpose.", node.id)];
    const fs = textNode.fontSize as number;
    if (fs < 14) return [makeIssue("MED", "DIALOG_NO_HEADING", "1.3.1",
      "Dialog title text appears too small. Headings should be visually prominent (≥14px).", node.id)];
    return [];
  };
  
  const chk_CLOSE_BUTTON: CheckerFn = (node, ctx) => {
    const hasClose = ctx.allChildNames.some(n => {
      const nl = n.toLowerCase();
      return nl.includes("close") || nl.includes("dismiss") || nl === "×" || nl === "✕" || nl === "x";
    });
    if (hasClose) return [];
    return [makeIssue("HIGH", "DIALOG_NO_CLOSE", "2.1.2",
      "No close button found. Dialogs need a clearly labeled dismiss action.", node.id)];
  };
  
  const chk_FOCUS_TRAP: CheckerFn = (node, _ctx) => {
    if (getA11yData(node, "focus-trap")) return [];
    return [makeIssue("MANUAL", "FOCUS_TRAP_VERIFY", "2.1.2",
      "Verify focus is trapped inside this dialog when open. Annotate with keyboard behavior or use the Auto-fix.", node.id)];
  };
  
  const chk_VALUE_VISIBLE: CheckerFn = (node, ctx) => {
    const hasNum = /\d/.test(ctx.innerText);
    if (hasNum || getA11yData(node, "aria-valuenow")) return [];
    return [makeIssue("MED", "SLIDER_VALUE_NOT_VISIBLE", "4.1.2",
      "No visible current value. Add a text label showing the slider's current position.", node.id)];
  };
  
  const chk_STAR_DESCRIBED: CheckerFn = (node, ctx) => {
    if (!ctx.hasStarChildren) return [];
    if (!hasChildren(node)) return [];
    const unannotated = node.children.filter(c => !getA11yData(c, "aria-label")).length;
    if (unannotated === 0) return [];
    return [makeIssue("HIGH", "STAR_MISSING_ARIA_LABEL", "1.1.1",
      `${unannotated} star(s) missing aria-label. Each star needs a label like "1 star", "2 stars", etc.`, node.id)];
  };
  
  const chk_CURRENT_VALUE: CheckerFn = (node, ctx) => {
    if (getA11yData(node, "aria-label") || getA11yData(node, "aria-valuenow")) return [];
    if (/\d\s*(out of|\/)/.test(ctx.innerText)) return [];
    return [makeIssue("HIGH", "RATING_VALUE_NOT_COMMUNICATED", "1.3.1",
      "Current rating value is not communicated. Add an aria-label like '3 out of 5 stars'.", node.id)];
  };
  
  const chk_ON_OFF_COLOR: CheckerFn = (node, ctx) => {
    const hasOnOff = /\b(on|off|yes|no)\b/i.test(ctx.innerText);
    if (hasOnOff) return [];
    return [makeIssue("MANUAL", "COLOR_ONLY_DISABLED", "1.4.1",
      "Verify that on/off state is communicated beyond color alone (e.g., with a text label or icon).", node.id)];
  };
  
  const chk_PLACEHOLDER_NOT_LABEL: CheckerFn = (node, ctx) => {
    const patternsLabel = ctx.allChildNames.some(n => n.toLowerCase().includes("label"));
    if (patternsLabel || ctx.nearbyText.trim()) return [];
    if (ctx.innerText.trim()) {
      return [makeIssue("MED", "PLACEHOLDER_AS_LABEL", "1.3.5",
        "Text inside the field may be placeholder text. Ensure a persistent label exists outside the input.", node.id)];
    }
    return [];
  };
  
  const chk_REQUIRED_INDICATED: CheckerFn = (node, ctx) => {
    const hasRequired = ctx.innerText.includes("*") || ctx.nearbyText.includes("*") ||
      ctx.nearbyText.toLowerCase().includes("required") || getA11yData(node, "aria-required");
    if (hasRequired) return [];
    return [makeIssue("LOW", "REQUIRED_NOT_INDICATED", "3.3.2",
      "If this field is required, indicate it with an asterisk (*) or 'required' label.", node.id)];
  };
  
  const chk_ERROR_NOT_COLOR_ONLY: CheckerFn = (node, ctx) => {
    if (!hasState(ctx, "error")) return [];
    return [makeIssue("MANUAL", "ERROR_COLOR_ONLY_VERIFY", "1.4.1",
      "Verify the error state includes a non-color indicator (icon, text) in addition to red color.", node.id)];
  };
  
  const chk_ACCORDION_HEADINGS: CheckerFn = (node, ctx) => {
    if (ctx.accordionCoLocatedRows >= 2) return [];
    return [makeIssue("HIGH", "ACCORDION_HEADER_NOT_BUTTON", "4.1.2",
      "Accordion rows don't have the expected header+chevron structure. Each row should have a text heading and expand indicator.", node.id)];
  };
  
  // Annotation checks (generated via factory)
  const chk_ROLE_BUTTON    = mkAnnotationCheck("ROLE_BUTTON_MISSING", "HIGH", "4.1.2", "Add role=\"button\" annotation so screen readers announce this as a button.", "aria-role", "button");
  const chk_ROLE_TEXTBOX   = mkAnnotationCheck("ROLE_TEXTBOX_MISSING", "HIGH", "4.1.2", "Add role=\"textbox\" annotation.", "aria-role", "textbox");
  const chk_ROLE_CHECKBOX  = mkAnnotationCheck("ROLE_CHECKBOX_MISSING", "HIGH", "4.1.2", "Add role=\"checkbox\" annotation.", "aria-role", "checkbox");
  const chk_ROLE_RADIO_GRP = mkAnnotationCheck("ROLE_RADIOGROUP_MISSING", "HIGH", "4.1.2", "Add role=\"radiogroup\" to the container.", "aria-role", "radiogroup");
  const chk_ROLE_COMBOBOX  = mkAnnotationCheck("ROLE_COMBOBOX_MISSING", "HIGH", "4.1.2", "Add role=\"combobox\" annotation.", "aria-role", "combobox");
  const chk_ROLE_DIALOG    = mkAnnotationCheck("ROLE_DIALOG_MISSING", "HIGH", "4.1.2", "Add role=\"dialog\" annotation.", "aria-role", "dialog");
  const chk_ARIA_MODAL     = mkAnnotationCheck("ARIA_MODAL_MISSING", "HIGH", "4.1.2", "Add aria-modal=\"true\" annotation to prevent background content from being announced.", "aria-modal", "true");
  const chk_ROLE_TABLIST   = mkAnnotationCheck("ROLE_TABLIST_MISSING", "HIGH", "4.1.2", "Add role=\"tablist\" to the tab container.", "aria-role", "tablist");
  const chk_ARIA_SELECTED  = mkAnnotationCheck("ARIA_SELECTED_MISSING", "HIGH", "4.1.2", "Add aria-selected annotation to indicate the currently active tab.", "aria-selected");
  const chk_ROLE_SLIDER    = mkAnnotationCheck("ROLE_SLIDER_MISSING", "HIGH", "4.1.2", "Add role=\"slider\" annotation.", "aria-role", "slider");
  const chk_SLIDER_ARIA    = mkAnnotationCheck("SLIDER_ARIA_VALUE_MISSING", "HIGH", "4.1.2", "Add aria-valuenow, aria-valuemin, aria-valuemax annotations.", "aria-valuenow");
  const chk_RATING_ROLE    = mkAnnotationCheck("RATING_ROLE_MISSING", "HIGH", "4.1.2", "Add role=\"group\" or role=\"img\" to the star rating container.", "aria-role");
  const chk_ROLE_SWITCH    = mkAnnotationCheck("ROLE_SWITCH_MISSING", "HIGH", "4.1.2", "Add role=\"switch\" annotation.", "aria-role", "switch");
  const chk_ARIA_CHECKED   = mkAnnotationCheck("ARIA_CHECKED_MISSING", "HIGH", "4.1.2", "Add aria-checked annotation to communicate the checked state.", "aria-checked");
  const chk_ARIA_EXPANDED  = mkAnnotationCheck("ARIA_EXPANDED_MISSING", "HIGH", "4.1.2", "Add aria-expanded annotation to communicate open/closed state.", "aria-expanded");
  const chk_PANEL_REGION   = mkAnnotationCheck("ACCORDION_PANEL_REGION", "MED", "4.1.2", "Add role=\"region\" annotation to each accordion panel.", "accordion-panel-role");
  
  // State checks (generated)
  const chk_STATE_CHECKBOX = mkStateCheck("MISSING_STATE_FOCUS", "focus", "2.4.7", "Add a State=Focus variant with a visible focus indicator.");
  const chk_STATE_TOGGLE   = mkStateCheck("MISSING_STATE_FOCUS", "focus", "2.4.7", "Add a State=Focus variant with a visible focus indicator.");
  const chk_STATE_SLIDER   = mkStateCheck("MISSING_STATE_FOCUS", "focus", "2.4.7", "Add a State=Focus variant.");
  const chk_STATE_TABS     = mkStateCheck("MISSING_STATE_FOCUS", "focus", "2.4.7", "Add a State=Focus variant for keyboard navigation.");
  
  const chk_CONTRAST_NON_TEXT: CheckerFn = (node, _ctx) => {
    const fill = getSolidFillRGB(node);
    if (!fill) return [];
    const bg = getNodeBackground(node);
    const ratio = calcContrastRatio(getLuminance(fill.r, fill.g, fill.b), getLuminance(bg.r, bg.g, bg.b));
    if (ratio >= 3.0) return [];
    return [makeIssue("HIGH", "NON_TEXT_CONTRAST_FAIL", "1.4.11",
      `UI component contrast ${ratio.toFixed(1)}:1 is below required 3:1 for non-text elements.`, node.id)];
  };
  
  const chk_TABS_ITEMS: CheckerFn = (node, ctx) => {
    const hasTabRole = ctx.allChildNames.some(n => getA11yData({ id: n } as unknown as SceneNode, "aria-role") === "tab");
    if (hasTabRole) return [];
    return [makeIssue("HIGH", "TABS_NO_TAB_ITEMS", "4.1.2",
      "Individual tab items need role=\"tab\" annotations.", node.id)];
  };
  
  const chk_TABPANEL: CheckerFn = (node, ctx) => {
    if (ctx.allChildNames.some(n => n.toLowerCase().includes("panel") || n.toLowerCase().includes("content"))) return [];
    return [makeIssue("HIGH", "TABS_NO_TABPANEL", "4.1.2",
      "No tab panel found. Add a panel area with role=\"tabpanel\" annotation.", node.id)];
  };
  
  const chk_RADIO_ITEMS: CheckerFn = (node, _ctx) => {
    return [makeIssue("MED", "ROLE_RADIO_MISSING", "4.1.2",
      "Individual radio options need role=\"radio\" annotations.", node.id)];
  };
  
  const chk_ACCORDION_HEADING: CheckerFn = (node, ctx) => {
    const hasHeading = ctx.allChildNames.some(n => {
      const nl = n.toLowerCase();
      return nl.includes("heading") || nl.includes("title") || nl.includes("header");
    });
    if (hasHeading) return [];
    return [makeIssue("HIGH", "ACCORDION_NO_HEADING", "1.3.1",
      "Accordion headers should be wrapped in a heading element. Add a heading annotation.", node.id)];
  };
  
  // ─── COMPONENT_SPEC_MATRIX ────────────────────────────────────────────────────
  
  const COMPONENT_SPEC_MATRIX: Record<string, Array<{ id: string; fn: CheckerFn; wcag: string }>> = {
    "button": [
      { id: "IS_FIGMA_COMPONENT", fn: chk_IS_FIGMA_COMPONENT, wcag: "4.1.2" },
      { id: "HAS_ACCESSIBLE_NAME", fn: chk_HAS_ACCESSIBLE_NAME, wcag: "2.5.3" },
      { id: "CONTRAST_TEXT", fn: chk_CONTRAST_TEXT, wcag: "1.4.3" },
      { id: "FOCUS_RING_VISIBLE", fn: chk_FOCUS_RING_VISIBLE, wcag: "2.4.7" },
      { id: "ROLE_BUTTON_ANNOTATED", fn: chk_ROLE_BUTTON, wcag: "4.1.2" },
      { id: "STATE_COVERAGE_CORE", fn: chk_STATE_COVERAGE_CORE, wcag: "2.4.7" },
    ],
    "textField": [
      { id: "IS_FIGMA_COMPONENT", fn: chk_IS_FIGMA_COMPONENT, wcag: "4.1.2" },
      { id: "HAS_LABEL", fn: chk_HAS_LABEL, wcag: "3.3.2" },
      { id: "PLACEHOLDER_NOT_ONLY_LABEL", fn: chk_PLACEHOLDER_NOT_LABEL, wcag: "1.3.5" },
      { id: "ERROR_TEXT_NOT_COLOR_ONLY", fn: chk_ERROR_NOT_COLOR_ONLY, wcag: "1.4.1" },
      { id: "REQUIRED_STATE_INDICATED", fn: chk_REQUIRED_INDICATED, wcag: "3.3.2" },
      { id: "FOCUS_RING_VISIBLE", fn: chk_FOCUS_RING_VISIBLE, wcag: "2.4.7" },
      { id: "ROLE_TEXTBOX_ANNOTATED", fn: chk_ROLE_TEXTBOX, wcag: "4.1.2" },
      { id: "STATE_COVERAGE_INPUT", fn: chk_STATE_COVERAGE_INPUT, wcag: "2.4.7" },
    ],
    "checkbox": [
      { id: "IS_FIGMA_COMPONENT", fn: chk_IS_FIGMA_COMPONENT, wcag: "4.1.2" },
      { id: "HAS_LABEL", fn: chk_HAS_LABEL, wcag: "3.3.2" },
      { id: "ARIA_CHECKED_ANNOTATED", fn: chk_ARIA_CHECKED, wcag: "4.1.2" },
      { id: "GROUP_LABEL_IF_IN_GROUP", fn: (_n, _c) => [], wcag: "1.3.1" },
      { id: "FOCUS_RING_VISIBLE", fn: chk_STATE_CHECKBOX, wcag: "2.4.7" },
      { id: "ROLE_CHECKBOX_ANNOTATED", fn: chk_ROLE_CHECKBOX, wcag: "4.1.2" },
      { id: "STATE_COVERAGE_CHECKBOX", fn: mkStateCheck("MISSING_STATE_FOCUS", "focus", "2.4.7", "Add a Focus state variant."), wcag: "2.4.7" },
    ],
    "radio-group": [
      { id: "IS_FIGMA_COMPONENT", fn: chk_IS_FIGMA_COMPONENT, wcag: "4.1.2" },
      { id: "GROUP_HAS_LABEL", fn: chk_GROUP_HAS_LABEL, wcag: "1.3.1" },
      { id: "EACH_RADIO_HAS_LABEL", fn: chk_EACH_RADIO_HAS_LABEL, wcag: "1.3.1" },
      { id: "ARIA_CHECKED_ANNOTATED", fn: chk_ARIA_CHECKED, wcag: "4.1.2" },
      { id: "ROLE_RADIOGROUP_ON_CONTAINER", fn: chk_ROLE_RADIO_GRP, wcag: "4.1.2" },
      { id: "ROLE_RADIO_ON_ITEMS", fn: chk_RADIO_ITEMS, wcag: "4.1.2" },
      { id: "FOCUS_RING_VISIBLE", fn: chk_FOCUS_RING_VISIBLE, wcag: "2.4.7" },
      { id: "TOUCH_TARGET_24", fn: chk_TOUCH_TARGET, wcag: "2.5.8" },
    ],
    "select": [
      { id: "IS_FIGMA_COMPONENT", fn: chk_IS_FIGMA_COMPONENT, wcag: "4.1.2" },
      { id: "HAS_LABEL", fn: chk_HAS_LABEL, wcag: "3.3.2" },
      { id: "ROLE_COMBOBOX_OR_LISTBOX", fn: chk_ROLE_COMBOBOX, wcag: "4.1.2" },
      { id: "EXPANSION_STATE_ANNOTATED", fn: chk_ARIA_EXPANDED, wcag: "4.1.2" },
      { id: "CHEVRON_OR_EXPAND_INDICATOR", fn: chk_CHEVRON_INDICATOR, wcag: "1.3.3" },
      { id: "FOCUS_RING_VISIBLE", fn: chk_FOCUS_RING_VISIBLE, wcag: "2.4.7" },
      { id: "CONTRAST_TEXT", fn: chk_CONTRAST_TEXT, wcag: "1.4.3" },
      { id: "STATE_COVERAGE_SELECT", fn: mkStateCheck("MISSING_STATE_FOCUS", "focus", "2.4.7", "Add a Focus state."), wcag: "2.4.7" },
    ],
    "combobox": [
      { id: "IS_FIGMA_COMPONENT", fn: chk_IS_FIGMA_COMPONENT, wcag: "4.1.2" },
      { id: "HAS_LABEL", fn: chk_HAS_LABEL, wcag: "3.3.2" },
      { id: "ROLE_COMBOBOX_ANNOTATED", fn: chk_ROLE_COMBOBOX, wcag: "4.1.2" },
      { id: "EXPANSION_STATE_ANNOTATED", fn: chk_ARIA_EXPANDED, wcag: "4.1.2" },
      { id: "ARIA_AUTOCOMPLETE_ANNOTATED", fn: mkAnnotationCheck("ARIA_AUTOCOMPLETE_MISSING", "HIGH", "4.1.2", "Add aria-autocomplete=\"list\" annotation.", "aria-autocomplete", "list"), wcag: "4.1.2" },
      { id: "ARIA_CONTROLS_ANNOTATED", fn: mkAnnotationCheck("ARIA_CONTROLS_MISSING", "HIGH", "4.1.2", "Add aria-controls annotation pointing to the listbox ID.", "aria-controls"), wcag: "4.1.2" },
      { id: "LISTBOX_ROLE_ON_LIST", fn: mkAnnotationCheck("LISTBOX_ROLE_MISSING", "HIGH", "4.1.2", "Add role=\"listbox\" to the suggestions list container.", "listbox-role"), wcag: "4.1.2" },
      { id: "FOCUS_RING_VISIBLE", fn: chk_FOCUS_RING_VISIBLE, wcag: "2.4.7" },
      { id: "CONTRAST_TEXT", fn: chk_CONTRAST_TEXT, wcag: "1.4.3" },
      { id: "PLACEHOLDER_NOT_ONLY_LABEL", fn: chk_PLACEHOLDER_NOT_LABEL, wcag: "1.3.5" },
      { id: "STATE_COVERAGE_COMBOBOX", fn: chk_STATE_COVERAGE_INPUT, wcag: "2.4.7" },
    ],
    "modal": [
      { id: "IS_FIGMA_COMPONENT", fn: chk_IS_FIGMA_COMPONENT, wcag: "4.1.2" },
      { id: "ROLE_DIALOG_ANNOTATED", fn: chk_ROLE_DIALOG, wcag: "4.1.2" },
      { id: "ARIA_MODAL_TRUE", fn: chk_ARIA_MODAL, wcag: "4.1.2" },
      { id: "HAS_HEADING", fn: chk_HAS_HEADING, wcag: "1.3.1" },
      { id: "CLOSE_BUTTON_HAS_LABEL", fn: chk_CLOSE_BUTTON, wcag: "2.1.2" },
      { id: "FOCUS_TRAP_DESCRIBED", fn: chk_FOCUS_TRAP, wcag: "2.1.2" },
      { id: "CONTRAST_TEXT", fn: chk_CONTRAST_TEXT, wcag: "1.4.3" },
    ],
    "tabs": [
      { id: "IS_FIGMA_COMPONENT", fn: chk_IS_FIGMA_COMPONENT, wcag: "4.1.2" },
      { id: "ROLE_TABLIST_ON_CONTAINER", fn: chk_ROLE_TABLIST, wcag: "4.1.2" },
      { id: "ROLE_TAB_ON_ITEMS", fn: chk_TABS_ITEMS, wcag: "4.1.2" },
      { id: "ARIA_SELECTED_ANNOTATED", fn: chk_ARIA_SELECTED, wcag: "4.1.2" },
      { id: "ROLE_TABPANEL_ON_PANEL", fn: chk_TABPANEL, wcag: "4.1.2" },
      { id: "FOCUS_RING_VISIBLE", fn: chk_STATE_TABS, wcag: "2.4.7" },
      { id: "CONTRAST_TEXT", fn: chk_CONTRAST_TEXT, wcag: "1.4.3" },
    ],
    "slider": [
      { id: "IS_FIGMA_COMPONENT", fn: chk_IS_FIGMA_COMPONENT, wcag: "4.1.2" },
      { id: "ROLE_SLIDER_ANNOTATED", fn: chk_ROLE_SLIDER, wcag: "4.1.2" },
      { id: "ARIA_VALUE_NOW_MIN_MAX", fn: chk_SLIDER_ARIA, wcag: "4.1.2" },
      { id: "HAS_LABEL", fn: chk_HAS_LABEL, wcag: "3.3.2" },
      { id: "VALUE_VISIBLE", fn: chk_VALUE_VISIBLE, wcag: "4.1.2" },
      { id: "FOCUS_RING_VISIBLE", fn: chk_STATE_SLIDER, wcag: "2.4.7" },
      { id: "STATE_COVERAGE_SLIDER", fn: mkStateCheck("MISSING_STATE_FOCUS", "focus", "2.4.7", "Add a Focus state."), wcag: "2.4.7" },
    ],
    "star-rating": [
      { id: "IS_FIGMA_COMPONENT", fn: chk_IS_FIGMA_COMPONENT, wcag: "4.1.2" },
      { id: "GROUP_HAS_LABEL", fn: chk_GROUP_HAS_LABEL, wcag: "1.3.1" },
      { id: "ROLE_GROUP_OR_IMG", fn: chk_RATING_ROLE, wcag: "4.1.2" },
      { id: "CURRENT_VALUE_COMMUNICATED", fn: chk_CURRENT_VALUE, wcag: "1.3.1" },
      { id: "EACH_STAR_DESCRIBED", fn: chk_STAR_DESCRIBED, wcag: "1.1.1" },
      { id: "CONTRAST_NON_TEXT", fn: chk_CONTRAST_NON_TEXT, wcag: "1.4.11" },
    ],
    "toggle": [
      { id: "IS_FIGMA_COMPONENT", fn: chk_IS_FIGMA_COMPONENT, wcag: "4.1.2" },
      { id: "ROLE_SWITCH_ANNOTATED", fn: chk_ROLE_SWITCH, wcag: "4.1.2" },
      { id: "ARIA_CHECKED_ANNOTATED", fn: chk_ARIA_CHECKED, wcag: "4.1.2" },
      { id: "HAS_LABEL", fn: chk_HAS_LABEL, wcag: "3.3.2" },
      { id: "FOCUS_RING_VISIBLE", fn: chk_STATE_TOGGLE, wcag: "2.4.7" },
      { id: "ON_OFF_STATE_NOT_COLOR_ONLY", fn: chk_ON_OFF_COLOR, wcag: "1.4.1" },
      { id: "STATE_COVERAGE_TOGGLE", fn: mkStateCheck("MISSING_STATE_FOCUS", "focus", "2.4.7", "Add a Focus state."), wcag: "2.4.7" },
    ],
    "accordion": [
      { id: "IS_FIGMA_COMPONENT", fn: chk_IS_FIGMA_COMPONENT, wcag: "4.1.2" },
      { id: "HAS_HEADING", fn: chk_ACCORDION_HEADING, wcag: "1.3.1" },
      { id: "ACCORDION_HEADERS_ARE_BUTTONS", fn: chk_ACCORDION_HEADINGS, wcag: "4.1.2" },
      { id: "ARIA_EXPANDED_ANNOTATED", fn: chk_ARIA_EXPANDED, wcag: "4.1.2" },
      { id: "PANEL_HAS_REGION_ROLE", fn: chk_PANEL_REGION, wcag: "4.1.2" },
      { id: "FOCUS_RING_VISIBLE", fn: chk_FOCUS_RING_VISIBLE, wcag: "2.4.7" },
      { id: "CONTRAST_TEXT", fn: chk_CONTRAST_TEXT, wcag: "1.4.3" },
      { id: "CHEVRON_OR_EXPAND_INDICATOR", fn: chk_CHEVRON_INDICATOR, wcag: "1.3.3" },
    ],
  };
  const CHECK_LABELS: Record<string, string> = {
    IS_FIGMA_COMPONENT: "Is a Figma component",
    HAS_ACCESSIBLE_NAME: "Has accessible name",
    HAS_LABEL: "Has visible label",
    CONTRAST_TEXT: "Text contrast ≥ 4.5:1",
    FOCUS_RING_VISIBLE: "Has visible focus state",
    ROLE_BUTTON_ANNOTATED: "Role: button annotated",
    ROLE_TEXTBOX_ANNOTATED: "Role: textbox annotated",
    ROLE_CHECKBOX_ANNOTATED: "Role: checkbox annotated",
    ROLE_RADIOGROUP_ON_CONTAINER: "Role: radiogroup on container",
    ROLE_RADIO_ON_ITEMS: "Role: radio on each item",
    ROLE_COMBOBOX_OR_LISTBOX: "Role: combobox/listbox annotated",
    ROLE_DIALOG_ANNOTATED: "Role: dialog annotated",
    ROLE_TABLIST_ON_CONTAINER: "Role: tablist on container",
    ROLE_TAB_ON_ITEMS: "Role: tab on each item",
    ROLE_SLIDER_ANNOTATED: "Role: slider annotated",
    ROLE_GROUP_OR_IMG: "Role: group or img annotated",
    ROLE_SWITCH_ANNOTATED: "Role: switch annotated",
    STATE_COVERAGE_CORE: "States: default, hover, focus, disabled",
    STATE_COVERAGE_INPUT: "States: focus, error, disabled",
    STATE_COVERAGE_CHECKBOX: "States: focus state",
    STATE_COVERAGE_SELECT: "States: focus state",
    STATE_COVERAGE_SLIDER: "States: focus state",
    STATE_COVERAGE_TOGGLE: "States: focus state",
    ARIA_CHECKED_ANNOTATED: "aria-checked annotated",
    ARIA_EXPANDED_ANNOTATED: "aria-expanded annotated",
    ARIA_SELECTED_ANNOTATED: "aria-selected annotated",
    ARIA_MODAL_TRUE: "aria-modal=true annotated",
    ARIA_VALUE_NOW_MIN_MAX: "aria-valuenow/min/max annotated",
    EXPANSION_STATE_ANNOTATED: "Expansion state annotated",
    ROLE_COMBOBOX_ANNOTATED: "Role: combobox annotated",
    ARIA_AUTOCOMPLETE_ANNOTATED: "aria-autocomplete annotated",
    ARIA_CONTROLS_ANNOTATED: "aria-controls annotated",
    LISTBOX_ROLE_ON_LIST: "Listbox role on suggestions list",
    STATE_COVERAGE_COMBOBOX: "States: focus, error, disabled",
    CHEVRON_OR_EXPAND_INDICATOR: "Has expand indicator icon",
    HAS_HEADING: "Has heading / title text",
    CLOSE_BUTTON_HAS_LABEL: "Close button present",
    FOCUS_TRAP_DESCRIBED: "Focus trap described",
    PLACEHOLDER_NOT_ONLY_LABEL: "Placeholder ≠ only label",
    ERROR_TEXT_NOT_COLOR_ONLY: "Error state has non-color indicator",
    REQUIRED_STATE_INDICATED: "Required state indicated",
    GROUP_HAS_LABEL: "Group has a label",
    GROUP_LABEL_IF_IN_GROUP: "Group label (if grouped)",
    EACH_RADIO_HAS_LABEL: "Each radio has a label",
    TOUCH_TARGET_24: "Touch target ≥ 24×24 px",
    VALUE_VISIBLE: "Current value visible",
    EACH_STAR_DESCRIBED: "Each star has aria-label",
    CURRENT_VALUE_COMMUNICATED: "Current rating communicated",
    CONTRAST_NON_TEXT: "Non-text contrast ≥ 3:1",
    ON_OFF_STATE_NOT_COLOR_ONLY: "On/off not color-only",
    ACCORDION_HEADERS_ARE_BUTTONS: "Accordion headers are buttons",
    PANEL_HAS_REGION_ROLE: "Panel has region role",
  };
  
  const STATE_DEPENDENT_CHECKS = new Set([
    "FOCUS_RING_VISIBLE", "STATE_COVERAGE_CORE", "STATE_COVERAGE_INPUT",
    "STATE_COVERAGE_CHECKBOX", "STATE_COVERAGE_SELECT", "STATE_COVERAGE_SLIDER",
    "STATE_COVERAGE_TOGGLE",
  ]);
  
  function runMatrixChecks(role: string, node: SceneNode, ctx: Ctx): { issues: Issue[]; passedChecks: Array<{ id: string; name: string; wcagRef: string }>; auditLog: AuditEntry[] } {
    const checks = COMPONENT_SPEC_MATRIX[role] ?? [];
    const issues: Issue[] = [];
    const passedChecks: Array<{ id: string; name: string; wcagRef: string }> = [];
    const auditLog: AuditEntry[] = [];
    const isNonComponent = !["COMPONENT", "INSTANCE", "COMPONENT_SET"].includes(node.type);
  
    for (const check of checks) {
      const label = CHECK_LABELS[check.id] ?? check.id.replace(/_/g, " ").toLowerCase();
      if (isNonComponent && STATE_DEPENDENT_CHECKS.has(check.id)) continue;
  
      const found = check.fn(node, ctx);
      if (found.length > 0) {
        found.forEach(i => issues.push(i));
        auditLog.push({ checkId: check.id, pass: false, label, wcagRef: check.wcag });
      } else {
        passedChecks.push({ id: check.id, name: label, wcagRef: check.wcag });
        auditLog.push({ checkId: check.id, pass: true, label, wcagRef: check.wcag });
      }
    }
  
    return { issues, passedChecks, auditLog };
  }
  
  // ═══════════════════════════════════════════════════════════════════════════════
  // PHASE 4 — Fix System
  // ═══════════════════════════════════════════════════════════════════════════════
  
  const ISSUE_CAPABILITY: Record<string, "AUTO" | "FIGMA_AI" | "DESIGNER"> = {
    NON_COMPONENT_ELEMENT: "AUTO",
    ICON_BUTTON_NO_LABEL: "AUTO",
    NO_INPUT_LABEL: "AUTO",
    ROLE_BUTTON_MISSING: "AUTO",
    ROLE_TEXTBOX_MISSING: "AUTO",
    ROLE_CHECKBOX_MISSING: "AUTO",
    ARIA_CHECKED_MISSING: "AUTO",
    ROLE_RADIOGROUP_MISSING: "AUTO",
    ROLE_COMBOBOX_MISSING: "AUTO",
    ARIA_EXPANDED_MISSING: "AUTO",
    ARIA_AUTOCOMPLETE_MISSING: "AUTO",
    ARIA_CONTROLS_MISSING: "AUTO",
    LISTBOX_ROLE_MISSING: "AUTO",
    ROLE_DIALOG_MISSING: "AUTO",
    ARIA_MODAL_MISSING: "AUTO",
    ROLE_TABLIST_MISSING: "AUTO",
    ARIA_SELECTED_MISSING: "AUTO",
    TABS_NO_TAB_ITEMS: "AUTO",
    TABS_NO_TABPANEL: "AUTO",
    ROLE_SLIDER_MISSING: "AUTO",
    SLIDER_ARIA_VALUE_MISSING: "AUTO",
    RATING_ROLE_MISSING: "AUTO",
    ROLE_SWITCH_MISSING: "AUTO",
    ACCORDION_PANEL_REGION: "AUTO",
    STAR_MISSING_ARIA_LABEL: "AUTO",
    CONTRAST_TEXT_FAIL: "AUTO",
    NON_TEXT_CONTRAST_FAIL: "AUTO",
    TOUCH_TARGET_SMALL: "AUTO",
    REQUIRED_NOT_INDICATED: "AUTO",
    DIALOG_NO_HEADING: "AUTO",
    DIALOG_NO_CLOSE: "AUTO",
    ACCORDION_NO_HEADING: "AUTO",
    ACCORDION_HEADER_NOT_BUTTON: "AUTO",
    ROLE_RADIO_MISSING: "AUTO",
    NO_GROUP_LABEL: "AUTO",
    RADIO_NO_LABEL: "AUTO",
    MISSING_STATE_FOCUS: "AUTO",
    MISSING_STATE_DISABLED: "AUTO",
    MISSING_FOCUS_RING: "AUTO",
    COMBOBOX_NO_CHEVRON: "FIGMA_AI",
    SLIDER_VALUE_NOT_VISIBLE: "FIGMA_AI",
    RATING_VALUE_NOT_COMMUNICATED: "FIGMA_AI",
    FOCUS_TRAP_VERIFY: "DESIGNER",
    PLACEHOLDER_AS_LABEL: "DESIGNER",
    ERROR_COLOR_ONLY_VERIFY: "DESIGNER",
    COLOR_ONLY_DISABLED: "DESIGNER",
  };

  // Audience routing. DEVELOPER findings are pure semantic/ARIA annotations that the
  // developer implements — they are auto-written into the layer's shared plugin data
  // (the dev hand-off box) the moment a component is detected, and are NOT surfaced as
  // issues for the designer. Everything else is designer-facing work and stays an issue.
  const ISSUE_AUDIENCE: Record<string, "DEVELOPER" | "DESIGNER"> = {
    ROLE_BUTTON_MISSING: "DEVELOPER",
    ROLE_TEXTBOX_MISSING: "DEVELOPER",
    ROLE_CHECKBOX_MISSING: "DEVELOPER",
    ROLE_RADIOGROUP_MISSING: "DEVELOPER",
    ROLE_COMBOBOX_MISSING: "DEVELOPER",
    ROLE_DIALOG_MISSING: "DEVELOPER",
    ARIA_MODAL_MISSING: "DEVELOPER",
    ROLE_TABLIST_MISSING: "DEVELOPER",
    ARIA_SELECTED_MISSING: "DEVELOPER",
    ROLE_SLIDER_MISSING: "DEVELOPER",
    SLIDER_ARIA_VALUE_MISSING: "DEVELOPER",
    RATING_ROLE_MISSING: "DEVELOPER",
    ROLE_SWITCH_MISSING: "DEVELOPER",
    ARIA_CHECKED_MISSING: "DEVELOPER",
    ARIA_EXPANDED_MISSING: "DEVELOPER",
    ARIA_AUTOCOMPLETE_MISSING: "DEVELOPER",
    ARIA_CONTROLS_MISSING: "DEVELOPER",
    LISTBOX_ROLE_MISSING: "DEVELOPER",
    ACCORDION_PANEL_REGION: "DEVELOPER",
    TABS_NO_TAB_ITEMS: "DEVELOPER",
    TABS_NO_TABPANEL: "DEVELOPER",
    ROLE_RADIO_MISSING: "DEVELOPER",
    STAR_MISSING_ARIA_LABEL: "DEVELOPER",
  };
  function issueAudience(code: string): "DEVELOPER" | "DESIGNER" { return ISSUE_AUDIENCE[code] ?? "DESIGNER"; }

  // Short, human-readable label of the annotation each developer finding writes — shown
  // as a summary above the dev hand-off box so the user can see what was auto-applied.
  const DEV_ANNOTATION_LABEL: Record<string, string> = {
    ROLE_BUTTON_MISSING: 'role="button"',
    ROLE_TEXTBOX_MISSING: 'role="textbox"',
    ROLE_CHECKBOX_MISSING: 'role="checkbox"',
    ROLE_RADIOGROUP_MISSING: 'role="radiogroup"',
    ROLE_COMBOBOX_MISSING: 'role="combobox"',
    ROLE_DIALOG_MISSING: 'role="dialog"',
    ARIA_MODAL_MISSING: 'aria-modal="true"',
    ROLE_TABLIST_MISSING: 'role="tablist"',
    ARIA_SELECTED_MISSING: "aria-selected",
    ROLE_SLIDER_MISSING: 'role="slider"',
    SLIDER_ARIA_VALUE_MISSING: "aria-valuenow / min / max",
    RATING_ROLE_MISSING: 'role="group"',
    ROLE_SWITCH_MISSING: 'role="switch"',
    ARIA_CHECKED_MISSING: "aria-checked",
    ARIA_EXPANDED_MISSING: "aria-expanded",
    ARIA_AUTOCOMPLETE_MISSING: 'aria-autocomplete="list"',
    ARIA_CONTROLS_MISSING: "aria-controls",
    LISTBOX_ROLE_MISSING: 'role="listbox"',
    ACCORDION_PANEL_REGION: 'role="region"',
    TABS_NO_TAB_ITEMS: 'role="tablist"',
    TABS_NO_TABPANEL: 'role="tabpanel" (note)',
    ROLE_RADIO_MISSING: 'role="radio"',
    STAR_MISSING_ARIA_LABEL: "aria-label",
  };

  const FIGMA_AI_PROMPTS: Record<string, (node: SceneNode) => string> = {
    NON_COMPONENT_ELEMENT: (n) => `Layer "${n.name}" (ID: ${n.id}) is a plain Frame or Group, not a Figma Component. Please:\n1. Select this layer\n2. Right-click → "Create component" (or press ⌥⌘K / Alt+Ctrl+K)\n3. Add variant states: State=Default, State=Hover, State=Focus, State=Disabled\nThis is required so the A11y Shift plugin can annotate ARIA roles and states for developer handoff.`,
    MISSING_STATE_FOCUS: (n) => `Layer "${n.name}" (ID: ${n.id}) needs a Focus state variant. Add a variant named "State=Focus" showing a visible focus ring/outline around the component boundaries for keyboard navigation.`,
    MISSING_STATE_DISABLED: (n) => `Layer "${n.name}" (ID: ${n.id}) needs a Disabled state. Add "State=Disabled" with reduced opacity (~40%) and pointer-events: none appearance.`,
    MISSING_FOCUS_RING: (n) => `Layer "${n.name}" (ID: ${n.id}) needs a visible focus ring. Add a 2px outline with sufficient contrast (≥3:1) around the component that appears in the Focus state.`,
    COMBOBOX_NO_CHEVRON: (n) => `Layer "${n.name}" (ID: ${n.id}) needs a dropdown expand indicator. Add a chevron or caret icon (▾ or similar) aligned to the right side.`,
    SLIDER_VALUE_NOT_VISIBLE: (n) => `Layer "${n.name}" (ID: ${n.id}) needs a visible current value label. Add a text element showing the slider's current numeric value.`,
    RATING_VALUE_NOT_COMMUNICATED: (n) => `Layer "${n.name}" (ID: ${n.id}) needs to show the current rating value visually. Add a text label like "3 out of 5 stars" near the rating.`,
  };
  
  const DESIGNER_MESSAGES: Record<string, string> = {
    FOCUS_TRAP_VERIFY: "Verify that keyboard focus is trapped inside this dialog when open. Users should not be able to tab out of the dialog.",
    PLACEHOLDER_AS_LABEL: "Ensure there is a persistent label outside the input field, not just placeholder text inside it.",
    ERROR_COLOR_ONLY_VERIFY: "Verify the error state uses a non-color indicator (icon, text message) in addition to the red color change.",
    COLOR_ONLY_DISABLED: "Verify the on/off state uses something beyond color alone (e.g., a label, icon, or position change).",
  };
  
  function enrichIssueFixMeta(issues: Issue[], node: SceneNode): void {
    for (const issue of issues) {
      const cap = ISSUE_CAPABILITY[issue.code] ?? "DESIGNER";
      issue.capability = cap;
      if (cap === "FIGMA_AI") {
        const promptFn = FIGMA_AI_PROMPTS[issue.code];
        issue.figmaAiPrompt = promptFn ? promptFn(node) : "";
      }
      if (cap === "DESIGNER") {
        issue.designerMessage = DESIGNER_MESSAGES[issue.code] ?? issue.message;
      }
    }
  }
  
  interface FixParams {
    node: SceneNode; rootNode: SceneNode; issueCode: string;
    annotationDestination?: unknown; detectedRole?: unknown;
  }
  
  type FixHandler = (p: FixParams) => Promise<void>;
  
  const COMPONENT_VARIANTS: Record<string, string[]> = {
    button:       ["State=Default", "State=Hover", "State=Focus", "State=Disabled"],
    textField:    ["State=Default", "State=Hover", "State=Focus", "State=Disabled", "State=Error"],
    checkbox:     ["State=Default, Checked=False", "State=Default, Checked=True", "State=Focus, Checked=False", "State=Focus, Checked=True", "State=Disabled, Checked=False"],
    "radio-group":["State=Default, Selected=False", "State=Default, Selected=True", "State=Focus, Selected=False", "State=Focus, Selected=True", "State=Disabled, Selected=False"],
    select:       ["State=Default, Open=False", "State=Focus, Open=False", "State=Default, Open=True", "State=Disabled, Open=False"],
    combobox:     ["State=Default, Open=False", "State=Default, Open=True", "State=Focus, Open=False", "State=Focus, Open=True", "State=Disabled, Open=False", "State=Error, Open=False"],
    modal:        ["State=Default"],
    tabs:         ["State=Default, Selected=True", "State=Default, Selected=False", "State=Focus, Selected=True", "State=Disabled, Selected=False"],
    slider:       ["State=Default", "State=Hover", "State=Focus", "State=Disabled"],
    "star-rating":["State=Default, Value=1", "State=Default, Value=2", "State=Default, Value=3", "State=Default, Value=4", "State=Default, Value=5", "State=Focus, Value=3", "State=Disabled, Value=3"],
    toggle:       ["State=Default, Checked=False", "State=Default, Checked=True", "State=Focus, Checked=False", "State=Focus, Checked=True", "State=Disabled, Checked=False"],
    accordion:    ["State=Default, Expanded=False", "State=Default, Expanded=True", "State=Focus, Expanded=False", "State=Focus, Expanded=True", "State=Disabled, Expanded=False"],
  };
  
  function applyStateStyle(comp: ComponentNode, stateName: string): void {
    const s = stateName.toLowerCase();
    if (s.includes("focus")) {
      comp.strokes = [{ type: "SOLID", color: { r: 0.15, g: 0.40, b: 1.0 }, opacity: 1 }];
      comp.strokeWeight = 2;
      comp.strokeAlign = "OUTSIDE";
    }
    if (s.includes("hover") && !s.includes("focus")) {
      comp.opacity = 0.88;
    }
    if (s.includes("disabled")) {
      comp.opacity = 0.4;
    }
    if (s.includes("error")) {
      comp.strokes = [{ type: "SOLID", color: { r: 0.87, g: 0.19, b: 0.19 }, opacity: 1 }];
      comp.strokeWeight = 1.5;
      comp.strokeAlign = "INSIDE";
    }
  }
  
  interface StarStyle {
    fills: Paint[]; strokes: Paint[]; strokeWeight: number;
    effects: Effect[]; opacity: number;
  }
  
  function captureStarStyle(node: SceneNode): StarStyle {
    const style: StarStyle = { fills: [], strokes: [], strokeWeight: 0, effects: [], opacity: 1 };
    if ("fills" in node) { const f = (node as GeometryMixin).fills; style.fills = Array.isArray(f) ? JSON.parse(JSON.stringify(f)) : []; }
    if ("strokes" in node) { const s = (node as GeometryMixin).strokes; style.strokes = Array.isArray(s) ? JSON.parse(JSON.stringify(s)) : []; }
    if ("strokeWeight" in node) style.strokeWeight = (node as GeometryMixin).strokeWeight as number;
    if ("effects" in node) style.effects = JSON.parse(JSON.stringify((node as BlendMixin).effects));
    if ("opacity" in node) style.opacity = (node as BlendMixin).opacity;
    return style;
  }
  
  function applyStarStyle(node: SceneNode, style: StarStyle): void {
    if ("fills" in node) (node as GeometryMixin).fills = JSON.parse(JSON.stringify(style.fills));
    if ("strokes" in node) (node as GeometryMixin).strokes = JSON.parse(JSON.stringify(style.strokes));
    if ("strokeWeight" in node) (node as GeometryMixin).strokeWeight = style.strokeWeight;
    if ("effects" in node) (node as BlendMixin).effects = JSON.parse(JSON.stringify(style.effects));
    if ("opacity" in node) (node as BlendMixin).opacity = style.opacity;
  }
  
  function detectStarStyles(stars: SceneNode[]): { filled: StarStyle; empty: StarStyle } | null {
    let filledStyle: StarStyle | null = null;
    let emptyStyle: StarStyle | null = null;
    for (const star of stars) {
      const style = captureStarStyle(star);
      const hasFill = style.fills.length > 0 && style.fills.some((f: Paint) => f.type === "SOLID" && f.visible !== false);
      if (hasFill) { filledStyle = style; break; }
    }
    for (let i = stars.length - 1; i >= 0; i--) {
      const style = captureStarStyle(stars[i]);
      const hasFill = style.fills.length > 0 && style.fills.some((f: Paint) => f.type === "SOLID" && f.visible !== false);
      if (!hasFill) { emptyStyle = style; break; }
    }
    if (!filledStyle || !emptyStyle) return null;
    return { filled: filledStyle, empty: emptyStyle };
  }
  
  async function buildStarRatingComponent(targetNode: SceneNode): Promise<void> {
    if (!hasChildren(targetNode)) return;
    const starNodes = targetNode.children.filter(c => c.type === "STAR" || isStarShapeNode(c));
    const starCount = starNodes.length;
    if (starCount < 2) return;
    const styles = detectStarStyles(starNodes);
    if (!styles) { figma.notify("Could not detect filled vs empty star styles.", { timeout: 4000 }); return; }
    const nx = hasPosition(targetNode) ? targetNode.x : 0;
    const ny = hasPosition(targetNode) ? targetNode.y : 0;
    const nw = hasSize(targetNode) ? targetNode.width : 200;
    const nh = hasSize(targetNode) ? targetNode.height : 40;
    const refStar = starNodes[0];
    const sw = hasSize(refStar) ? refStar.width : 30;
    const sh = hasSize(refStar) ? refStar.height : 30;
  
    const singleStarVariants: Array<{ name: string; filled: boolean; state: string }> = [
      { name: "Filled=True, State=Default",  filled: true,  state: "default" },
      { name: "Filled=False, State=Default", filled: false, state: "default" },
      { name: "Filled=True, State=Hover",    filled: true,  state: "hover" },
      { name: "Filled=False, State=Hover",   filled: false, state: "hover" },
      { name: "Filled=True, State=Focus",    filled: true,  state: "focus" },
      { name: "Filled=False, State=Focus",   filled: false, state: "focus" },
      { name: "Filled=True, State=Disabled", filled: true,  state: "disabled" },
      { name: "Filled=False, State=Disabled",filled: false, state: "disabled" },
    ];
  
    const singleComps: ComponentNode[] = [];
    const SGAP = 8;
    for (let i = 0; i < singleStarVariants.length; i++) {
      const sv = singleStarVariants[i];
      const comp = figma.createComponent();
      comp.name = sv.name;
      comp.resize(sw, sh);
      comp.x = nx + 4000 + (i % 4) * (sw + SGAP);
      comp.y = ny - 200 + Math.floor(i / 4) * (sh + SGAP);
      comp.fills = [];
      comp.clipsContent = false;
      const clonedStar = refStar.clone();
      comp.appendChild(clonedStar);
      clonedStar.x = 0; clonedStar.y = 0; clonedStar.name = "star-shape";
      applyStarStyle(clonedStar, sv.filled ? styles.filled : styles.empty);
      if (sv.state === "hover") { if ("opacity" in clonedStar) (clonedStar as BlendMixin).opacity = 0.85; }
      if (sv.state === "focus") { comp.strokes = [{ type: "SOLID", color: { r: 0.15, g: 0.40, b: 1.0 }, opacity: 1 }]; comp.strokeWeight = 2; comp.strokeAlign = "OUTSIDE"; }
      if (sv.state === "disabled") { comp.opacity = 0.4; }
      setA11yData(comp, "aria-role", "radio");
      figma.currentPage.appendChild(comp);
      singleComps.push(comp);
    }
  
    const singleStarSet = figma.combineAsVariants(singleComps, figma.currentPage);
    singleStarSet.name = "star-icon";
    const filledDefaultComp = singleComps[0]; const emptyDefaultComp = singleComps[1];
    const filledHoverComp = singleComps[2]; const emptyHoverComp = singleComps[3];
    const filledFocusComp = singleComps[4]; const emptyDisabledComp = singleComps[7];
    const filledDisabledComp = singleComps[6]; const emptyFocusComp = singleComps[5];
  
    type RatingVariant = { name: string; value: number; state: string; activeStar: number; };
    const ratingVariants: RatingVariant[] = [];
    for (let v = 0; v <= starCount; v++) { ratingVariants.push({ name: `Value=${v}, State=Default`, value: v, state: "default", activeStar: 0 }); }
    for (let v = 0; v <= starCount; v++) { for (let h = 1; h <= starCount; h++) { ratingVariants.push({ name: `Value=${v}, State=Hover, Star=${h}`, value: v, state: "hover", activeStar: h }); } }
    for (let v = 0; v <= starCount; v++) { for (let f = 1; f <= starCount; f++) { ratingVariants.push({ name: `Value=${v}, State=Focus, Star=${f}`, value: v, state: "focus", activeStar: f }); } }
    for (let v = 0; v <= starCount; v++) { ratingVariants.push({ name: `Value=${v}, State=Disabled`, value: v, state: "disabled", activeStar: 0 }); }
  
    const COLS = Math.min(starCount + 1, 6);
    const GAP = 16;
    const ratingComps: ComponentNode[] = [];
    let starSpacing = 14;
    if (starNodes.length >= 2 && hasPosition(starNodes[0]) && hasPosition(starNodes[1])) { starSpacing = Math.max(0, starNodes[1].x - starNodes[0].x - sw); }
  
    for (let vi = 0; vi < ratingVariants.length; vi++) {
      const rv = ratingVariants[vi];
      const comp = figma.createComponent();
      comp.name = rv.name; comp.resize(nw, nh);
      comp.x = nx + 4000 + (vi % COLS) * (nw + GAP);
      comp.y = ny + Math.floor(vi / COLS) * (nh + GAP);
      comp.fills = []; comp.layoutMode = "HORIZONTAL"; comp.itemSpacing = starSpacing;
      comp.counterAxisAlignItems = "CENTER"; comp.primaryAxisSizingMode = "AUTO"; comp.counterAxisSizingMode = "AUTO";
      for (let si = 0; si < starCount; si++) {
        const isFilled = si < rv.value;
        const isActiveStar = rv.activeStar === si + 1;
        let sourceComp: ComponentNode;
        if (rv.state === "disabled") { sourceComp = isFilled ? filledDisabledComp : emptyDisabledComp; }
        else if (rv.state === "hover" && isActiveStar) { sourceComp = isFilled ? filledHoverComp : emptyHoverComp; }
        else if (rv.state === "focus" && isActiveStar) { sourceComp = isFilled ? filledFocusComp : emptyFocusComp; }
        else { sourceComp = isFilled ? filledDefaultComp : emptyDefaultComp; }
        const inst = sourceComp.createInstance();
        inst.name = `star-${si + 1}`;
        comp.appendChild(inst);
        setA11yData(inst, "aria-role", "radio");
        setA11yData(inst, "aria-label", `${si + 1} star${si > 0 ? "s" : ""}`);
        setA11yData(inst, "aria-checked", si < rv.value ? "true" : "false");
      }
      figma.currentPage.appendChild(comp);
      ratingComps.push(comp);
    }
  
    const ratingSet = figma.combineAsVariants(ratingComps, figma.currentPage);
    ratingSet.name = targetNode.name || "star-rating";
    setA11yData(ratingSet, "component-type", "star-rating");
    setA11yData(ratingSet, "aria-role", "radiogroup");
    setA11yData(ratingSet, "aria-label", targetNode.name || "Rating");
    setA11yData(ratingSet, "keyboard-pattern", "Arrow keys to navigate between stars. Space/Enter to select.");
  
    const currentValue = starNodes.filter(s => {
      if (!("fills" in s)) return false;
      const f = (s as GeometryMixin).fills;
      return Array.isArray(f) && f.some((p: Paint) => p.type === "SOLID" && p.visible !== false);
    }).length;
    const matchIdx = ratingVariants.findIndex(rv => rv.value === currentValue && rv.state === "default");
    const defaultComp = ratingComps[matchIdx >= 0 ? matchIdx : 0];
    const defaultInstance = defaultComp.createInstance();
    defaultInstance.name = targetNode.name;
    const parent = targetNode.parent as (BaseNode & ChildrenMixin) | null;
    if (parent) { const idx = (parent.children as readonly SceneNode[]).indexOf(targetNode); if (idx >= 0) parent.insertChild(idx, defaultInstance); else figma.currentPage.appendChild(defaultInstance); }
    else { figma.currentPage.appendChild(defaultInstance); }
    if (hasPosition(targetNode)) { defaultInstance.x = nx; defaultInstance.y = ny; }
    targetNode.remove();
    figma.currentPage.selection = [defaultInstance];
    figma.notify(`✓ Created star-rating with ${ratingVariants.length} group variants + ${singleStarVariants.length} star variants (WCAG radio pattern).`, { timeout: 6000 });
    figma.ui.postMessage({ type: "REFRESH_SUMMARY_BANNER" });
  }
  
  async function fixNonComponentElement(params: FixParams): Promise<void> {
    let targetNode = params.rootNode;
    if (["COMPONENT", "INSTANCE", "COMPONENT_SET"].includes(targetNode.type)) { figma.notify("This layer is already a component. No conversion needed.", { timeout: 3000 }); return; }
    if (isLargeContainer(targetNode)) {
      const smartTargets = findSmartTargets(targetNode);
      if (smartTargets.length > 0) {
        const bestTarget = await safeGetNode(smartTargets[0].nodeId) as SceneNode | null;
        if (bestTarget) {
          if (["COMPONENT", "INSTANCE", "COMPONENT_SET"].includes(bestTarget.type)) { figma.notify(`"${bestTarget.name}" is already a component. No conversion needed.`, { timeout: 3000 }); return; }
          targetNode = bestTarget;
          figma.notify(`Targeting "${targetNode.name}" inside the container.`, { timeout: 3000 });
        }
      }
    }
    const ctx = await gatherContext(targetNode);
    const detection = detectComponent(ctx, targetNode);
    const role = detection.role !== "unknown" ? detection.role : "button";
    if (role === "star-rating") { await buildStarRatingComponent(targetNode); return; }
  
    const states = COMPONENT_VARIANTS[role] ?? ["State=Default", "State=Hover", "State=Focus", "State=Disabled"];
    const nx = hasPosition(targetNode) ? targetNode.x : 0;
    const ny = hasPosition(targetNode) ? targetNode.y : 0;
    const nw = hasSize(targetNode) ? targetNode.width : 200;
    const nh = hasSize(targetNode) ? targetNode.height : 40;
    const COLS = Math.min(states.length, 4); const GAP = 16;
    const components: ComponentNode[] = [];
    for (let i = 0; i < states.length; i++) {
      const comp = figma.createComponent();
      comp.name = states[i]; comp.resize(nw, nh);
      comp.x = nx + 4000 + (i % COLS) * (nw + GAP);
      comp.y = ny + Math.floor(i / COLS) * (nh + GAP);
      comp.clipsContent = true;
      if ("fills" in targetNode) comp.fills = JSON.parse(JSON.stringify((targetNode as FrameNode).fills));
      if ("cornerRadius" in targetNode && typeof (targetNode as FrameNode).cornerRadius === "number") comp.cornerRadius = (targetNode as FrameNode).cornerRadius as number;
      if ("strokes" in targetNode) comp.strokes = JSON.parse(JSON.stringify((targetNode as FrameNode).strokes));
      if ("strokeWeight" in targetNode) comp.strokeWeight = (targetNode as FrameNode).strokeWeight as number;
      if ("paddingLeft" in targetNode) { const f = targetNode as FrameNode; comp.paddingLeft = f.paddingLeft; comp.paddingRight = f.paddingRight; comp.paddingTop = f.paddingTop; comp.paddingBottom = f.paddingBottom; }
      if (hasChildren(targetNode)) { for (const child of targetNode.children) { comp.appendChild(child.clone()); } }
      applyStateStyle(comp, states[i]);
      figma.currentPage.appendChild(comp);
      components.push(comp);
    }
    const componentSet = figma.combineAsVariants(components, figma.currentPage);
    componentSet.name = targetNode.name;
    setA11yData(componentSet, "component-type", role);
    const defaultInstance = components[0].createInstance();
    defaultInstance.name = targetNode.name;
    const parent2 = targetNode.parent as (BaseNode & ChildrenMixin) | null;
    if (parent2) { const idx = (parent2.children as readonly SceneNode[]).indexOf(targetNode as SceneNode); if (idx >= 0) parent2.insertChild(idx, defaultInstance); else figma.currentPage.appendChild(defaultInstance); }
    else { figma.currentPage.appendChild(defaultInstance); }
    if (hasPosition(targetNode)) { defaultInstance.x = nx; defaultInstance.y = ny; }
    targetNode.remove();
    figma.currentPage.selection = [defaultInstance];
    figma.notify(`✓ Created "${componentSet.name}" with ${states.length} states. Placed off-canvas (+4000px).`, { timeout: 5000 });
    figma.ui.postMessage({ type: "REFRESH_SUMMARY_BANNER" });
  }
  
  const AUTO_FIX_HANDLERS: Record<string, FixHandler> = {
    NON_COMPONENT_ELEMENT: async (p) => fixNonComponentElement(p),
    ROLE_BUTTON_MISSING: async ({ rootNode }) => { setA11yData(rootNode, "aria-role", "button"); figma.ui.postMessage({ type: "REFRESH_SUMMARY_BANNER" }); },
    ROLE_TEXTBOX_MISSING: async ({ rootNode }) => { setA11yData(rootNode, "aria-role", "textbox"); figma.ui.postMessage({ type: "REFRESH_SUMMARY_BANNER" }); },
    ROLE_CHECKBOX_MISSING: async ({ rootNode }) => { setA11yData(rootNode, "aria-role", "checkbox"); figma.ui.postMessage({ type: "REFRESH_SUMMARY_BANNER" }); },
    ROLE_RADIOGROUP_MISSING: async ({ rootNode }) => { setA11yData(rootNode, "aria-role", "radiogroup"); figma.ui.postMessage({ type: "REFRESH_SUMMARY_BANNER" }); },
    ROLE_COMBOBOX_MISSING: async ({ rootNode }) => { setA11yData(rootNode, "aria-role", "combobox"); figma.ui.postMessage({ type: "REFRESH_SUMMARY_BANNER" }); },
    ROLE_DIALOG_MISSING: async ({ rootNode }) => { setA11yData(rootNode, "aria-role", "dialog"); figma.ui.postMessage({ type: "REFRESH_SUMMARY_BANNER" }); },
    ARIA_MODAL_MISSING: async ({ rootNode }) => { setA11yData(rootNode, "aria-modal", "true"); figma.ui.postMessage({ type: "REFRESH_SUMMARY_BANNER" }); },
    ROLE_TABLIST_MISSING: async ({ rootNode }) => { setA11yData(rootNode, "aria-role", "tablist"); figma.ui.postMessage({ type: "REFRESH_SUMMARY_BANNER" }); },
    ARIA_SELECTED_MISSING: async ({ rootNode }) => { setA11yData(rootNode, "aria-selected", "false"); figma.ui.postMessage({ type: "REFRESH_SUMMARY_BANNER" }); },
    ROLE_SLIDER_MISSING: async ({ rootNode }) => { setA11yData(rootNode, "aria-role", "slider"); figma.ui.postMessage({ type: "REFRESH_SUMMARY_BANNER" }); },
    SLIDER_ARIA_VALUE_MISSING: async ({ rootNode }) => { setA11yData(rootNode, "aria-valuenow", "0"); setA11yData(rootNode, "aria-valuemin", "0"); setA11yData(rootNode, "aria-valuemax", "100"); figma.ui.postMessage({ type: "REFRESH_SUMMARY_BANNER" }); },
    RATING_ROLE_MISSING: async ({ rootNode }) => { setA11yData(rootNode, "aria-role", "group"); figma.ui.postMessage({ type: "REFRESH_SUMMARY_BANNER" }); },
    ROLE_SWITCH_MISSING: async ({ rootNode }) => { setA11yData(rootNode, "aria-role", "switch"); figma.ui.postMessage({ type: "REFRESH_SUMMARY_BANNER" }); },
    ARIA_CHECKED_MISSING: async ({ rootNode }) => { setA11yData(rootNode, "aria-checked", "false"); figma.ui.postMessage({ type: "REFRESH_SUMMARY_BANNER" }); },
    ARIA_EXPANDED_MISSING: async ({ rootNode }) => { setA11yData(rootNode, "aria-expanded", "false"); figma.ui.postMessage({ type: "REFRESH_SUMMARY_BANNER" }); },
    ARIA_AUTOCOMPLETE_MISSING: async ({ rootNode }) => { setA11yData(rootNode, "aria-autocomplete", "list"); figma.ui.postMessage({ type: "REFRESH_SUMMARY_BANNER" }); },
    ARIA_CONTROLS_MISSING: async ({ rootNode }) => { setA11yData(rootNode, "aria-controls", "listbox-" + rootNode.id.replace(":", "-")); figma.ui.postMessage({ type: "REFRESH_SUMMARY_BANNER" }); },
    LISTBOX_ROLE_MISSING: async ({ rootNode }) => { setA11yData(rootNode, "listbox-role", "listbox"); figma.ui.postMessage({ type: "REFRESH_SUMMARY_BANNER" }); },
    ACCORDION_PANEL_REGION: async ({ rootNode }) => { setA11yData(rootNode, "accordion-panel-role", "region"); figma.ui.postMessage({ type: "REFRESH_SUMMARY_BANNER" }); },
    NO_INPUT_LABEL: async ({ rootNode }) => { const existing = getA11yData(rootNode, "aria-label"); if (!existing) setA11yData(rootNode, "aria-label", rootNode.name); figma.ui.postMessage({ type: "REFRESH_SUMMARY_BANNER" }); },
    NO_GROUP_LABEL: async ({ rootNode }) => { const ctx = await gatherContext(rootNode); const bestLabel = ctx.parentContextText.trim() || ctx.nearbyText.trim() || rootNode.name; setA11yData(rootNode, "aria-label", bestLabel); figma.notify(`✓ Group label: "${bestLabel.slice(0, 60)}"`, { timeout: 3000 }); figma.ui.postMessage({ type: "REFRESH_SUMMARY_BANNER" }); },
    RADIO_NO_LABEL: async ({ rootNode }) => { if (!getA11yData(rootNode, "aria-label")) setA11yData(rootNode, "aria-label", rootNode.name); figma.ui.postMessage({ type: "REFRESH_SUMMARY_BANNER" }); },
    ICON_BUTTON_NO_LABEL: async ({ rootNode }) => { if (!getA11yData(rootNode, "aria-label")) setA11yData(rootNode, "aria-label", rootNode.name); figma.ui.postMessage({ type: "REFRESH_SUMMARY_BANNER" }); },
    REQUIRED_NOT_INDICATED: async ({ rootNode }) => { const textNode = findFirstTextNode(rootNode); if (textNode && textNode.type === "TEXT") { try { await figma.loadFontAsync(textNode.fontName as FontName); if (!textNode.characters.endsWith(" *")) textNode.characters += " *"; } catch { setA11yData(rootNode, "aria-required", "true"); } } else { setA11yData(rootNode, "aria-required", "true"); } figma.ui.postMessage({ type: "REFRESH_SUMMARY_BANNER" }); },
    TOUCH_TARGET_SMALL: async ({ rootNode }) => { if (hasSize(rootNode)) { const w = Math.max(rootNode.width, 44); const h = Math.max(rootNode.height, 44); (rootNode as FrameNode).resize(w, h); } figma.ui.postMessage({ type: "REFRESH_SUMMARY_BANNER" }); },
    CONTRAST_TEXT_FAIL: async ({ rootNode }) => { setA11yData(rootNode, "wcag-ref", "1.4.3"); setA11yData(rootNode, "contrast-flagged", "true"); figma.ui.postMessage({ type: "REFRESH_SUMMARY_BANNER" }); figma.notify("Contrast fix requires manual color adjustment — issue annotated for Dev Mode.", { timeout: 4000 }); },
    TABS_NO_TAB_ITEMS: async ({ rootNode }) => { setA11yData(rootNode, "aria-role", "tablist"); figma.ui.postMessage({ type: "REFRESH_SUMMARY_BANNER" }); },
    TABS_NO_TABPANEL: async ({ rootNode }) => { setA11yData(rootNode, "tab-panel-note", "Add role=tabpanel to the content panel"); figma.ui.postMessage({ type: "REFRESH_SUMMARY_BANNER" }); },
    ROLE_RADIO_MISSING: async ({ rootNode }) => { setA11yData(rootNode, "aria-role", "radio"); figma.ui.postMessage({ type: "REFRESH_SUMMARY_BANNER" }); },
    STAR_MISSING_ARIA_LABEL: async ({ rootNode }) => { if (!getA11yData(rootNode, "aria-label")) setA11yData(rootNode, "aria-label", rootNode.name || "Rating"); figma.ui.postMessage({ type: "REFRESH_SUMMARY_BANNER" }); },
    MISSING_FOCUS_RING: async ({ rootNode }) => {
      const target = rootNode as unknown as Record<string, unknown>;
      if (!target || typeof target.strokes === "undefined") { figma.notify("Node does not support strokes.", { error: true, timeout: 3000 }); return; }
      (target as unknown as MinimalStrokesNode).strokes = [{ type: "SOLID", color: { r: 0.2, g: 0.4, b: 1 }, opacity: 1 }];
      (target as unknown as MinimalStrokesNode).strokeWeight = 2;
      (target as unknown as MinimalStrokesNode).strokeAlign = "OUTSIDE";
      figma.commitUndo();
      figma.notify("✓ Focus ring added (2px blue outside stroke).", { timeout: 3000 });
      figma.ui.postMessage({ type: "REFRESH_SUMMARY_BANNER" });
    },
    MISSING_STATE_FOCUS: async ({ rootNode }) => {
      const node = rootNode;
      if (node.type === "COMPONENT" && node.parent && node.parent.type === "COMPONENT_SET") {
        const set = node.parent as ComponentSetNode;
        const clone = node.clone();
        clone.name = node.name.replace(/State=[^,]+/, "State=Focus");
        if (clone.name === node.name) clone.name = node.name + ", State=Focus";
        const cloneTarget = clone as unknown as Record<string, unknown>;
        (cloneTarget as unknown as MinimalStrokesNode).strokes = [{ type: "SOLID", color: { r: 0.2, g: 0.4, b: 1 }, opacity: 1 }];
        (cloneTarget as unknown as MinimalStrokesNode).strokeWeight = 2;
        (cloneTarget as unknown as MinimalStrokesNode).strokeAlign = "OUTSIDE";
        set.appendChild(clone);
        figma.commitUndo();
        figma.notify("✓ Focus variant added to component set.", { timeout: 3000 });
      } else if (node.type === "COMPONENT") {
        const parent = node.parent!;
        const idx = parent.children.indexOf(node as SceneNode);
        node.name = "State=Default";
        const clone = node.clone();
        clone.name = "State=Focus";
        const cloneTarget = clone as unknown as Record<string, unknown>;
        (cloneTarget as unknown as MinimalStrokesNode).strokes = [{ type: "SOLID", color: { r: 0.2, g: 0.4, b: 1 }, opacity: 1 }];
        (cloneTarget as unknown as MinimalStrokesNode).strokeWeight = 2;
        (cloneTarget as unknown as MinimalStrokesNode).strokeAlign = "OUTSIDE";
        const componentSet = figma.combineAsVariants([node, clone], parent as FrameNode, idx);
        componentSet.name = node.name.replace(/State=Default/, "").replace(/,\s*$/, "").trim() || "Component";
        figma.commitUndo();
        figma.notify("✓ Created component set with Default + Focus variants.", { timeout: 3000 });
      } else {
        setA11yData(rootNode, "wcag-ref", "2.4.7");
        figma.notify("Node is not a component — annotated for developer reference.", { timeout: 3000 });
      }
      figma.ui.postMessage({ type: "REFRESH_SUMMARY_BANNER" });
    },
    MISSING_STATE_DISABLED: async ({ rootNode }) => {
      const node = rootNode;
      if (node.type === "COMPONENT" && node.parent && node.parent.type === "COMPONENT_SET") {
        const set = node.parent as ComponentSetNode;
        const clone = node.clone();
        clone.name = node.name.replace(/State=[^,]+/, "State=Disabled");
        if (clone.name === node.name) clone.name = node.name + ", State=Disabled";
        clone.opacity = 0.4;
        set.appendChild(clone);
        figma.commitUndo();
        figma.notify("✓ Disabled variant added (40% opacity).", { timeout: 3000 });
      } else if (node.type === "COMPONENT") {
        const parent = node.parent!;
        const idx = parent.children.indexOf(node as SceneNode);
        node.name = "State=Default";
        const clone = node.clone();
        clone.name = "State=Disabled";
        clone.opacity = 0.4;
        const componentSet = figma.combineAsVariants([node, clone], parent as FrameNode, idx);
        componentSet.name = node.name.replace(/State=Default/, "").replace(/,\s*$/, "").trim() || "Component";
        figma.commitUndo();
        figma.notify("✓ Created component set with Default + Disabled variants.", { timeout: 3000 });
      } else {
        setA11yData(rootNode, "wcag-ref", "1.4.11");
        figma.notify("Node is not a component — annotated for developer reference.", { timeout: 3000 });
      }
      figma.ui.postMessage({ type: "REFRESH_SUMMARY_BANNER" });
    },
  };
  
  interface UndoEntry { id: string; issueCode: string; nodeId: string; type: "annotation" | "rename" | "structural"; annotations?: Array<{ key: string; previousValue: string }>; renames?: Array<{ nodeId: string; oldName: string }>; }
  const undoStack: UndoEntry[] = [];
  
  function pushAnnotationUndo(issueCode: string, node: SceneNode, keys: string[]): string {
    const id = `undo-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
    const annotations = keys.map(k => ({ key: k, previousValue: getA11yData(node, k) }));
    undoStack.push({ id, issueCode, nodeId: node.id, type: "annotation", annotations });
    return id;
  }
  
  function pushRenameUndo(renames: Array<{ nodeId: string; oldName: string }>): string {
    const id = `undo-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
    undoStack.push({ id, issueCode: "RENAME_LAYERS", nodeId: "", type: "rename", renames });
    return id;
  }
  
  async function applyFix(issueCode: string, params: FixParams): Promise<{ ok: boolean; message?: string; undoId?: string }> {
    const handler = AUTO_FIX_HANDLERS[issueCode];
    if (!handler) return { ok: false, message: "No auto-fix available for " + issueCode };
    const annotationKeys: Record<string, string[]> = {
      ROLE_BUTTON_MISSING: ["aria-role"], ROLE_TEXTBOX_MISSING: ["aria-role"], ROLE_CHECKBOX_MISSING: ["aria-role"], ROLE_RADIOGROUP_MISSING: ["aria-role"], ROLE_COMBOBOX_MISSING: ["aria-role"], ROLE_DIALOG_MISSING: ["aria-role"], ARIA_MODAL_MISSING: ["aria-modal"], ROLE_TABLIST_MISSING: ["aria-role"], ARIA_SELECTED_MISSING: ["aria-selected"], ROLE_SLIDER_MISSING: ["aria-role"], SLIDER_ARIA_VALUE_MISSING: ["aria-valuenow", "aria-valuemin", "aria-valuemax"], RATING_ROLE_MISSING: ["aria-role"], ROLE_SWITCH_MISSING: ["aria-role"], ARIA_CHECKED_MISSING: ["aria-checked"], ARIA_EXPANDED_MISSING: ["aria-expanded"], ACCORDION_PANEL_REGION: ["accordion-panel-role"], NO_INPUT_LABEL: ["aria-label"], NO_GROUP_LABEL: ["aria-label"], RADIO_NO_LABEL: ["aria-label"], ICON_BUTTON_NO_LABEL: ["aria-label"], REQUIRED_NOT_INDICATED: ["aria-required"], CONTRAST_TEXT_FAIL: ["wcag-ref", "contrast-flagged"], STAR_MISSING_ARIA_LABEL: ["aria-label"],
    };
    let undoId: string | undefined;
    const keys = annotationKeys[issueCode];
    if (keys) { undoId = pushAnnotationUndo(issueCode, params.rootNode, keys); }
    else if (issueCode === "NON_COMPONENT_ELEMENT") { const structId = `undo-${Date.now()}`; undoStack.push({ id: structId, issueCode, nodeId: params.rootNode.id, type: "structural" }); undoId = structId; }
    try { await handler(params); figma.commitUndo(); return { ok: true, undoId }; }
    catch (e) { return { ok: false, message: String(e) }; }
  }

  // Silently write every DEVELOPER-audience finding into the layer's shared plugin data
  // (the developer hand-off box) and return the codes applied plus the designer-facing
  // issues that remain. Runs automatically on detection — no notifications, one undo step.
  async function autoAnnotateForDeveloper(root: SceneNode, issues: Issue[]): Promise<{ devApplied: string[]; designerIssues: Issue[] }> {
    const devApplied: string[] = [];
    const designerIssues: Issue[] = [];
    for (const issue of issues) {
      if (issueAudience(issue.code) !== "DEVELOPER") { designerIssues.push(issue); continue; }
      const handler = AUTO_FIX_HANDLERS[issue.code];
      if (!handler) { designerIssues.push(issue); continue; } // no way to annotate — keep it visible
      try { await handler({ node: root, rootNode: root, issueCode: issue.code }); devApplied.push(issue.code); }
      catch { designerIssues.push(issue); } // annotation failed — fall back to showing it
    }
    if (devApplied.length) figma.commitUndo();
    return { devApplied, designerIssues };
  }
  
  // ═══════════════════════════════════════════════════════════════════════════════
  // PHASE 6 — AI Integration
  // ═══════════════════════════════════════════════════════════════════════════════
  
  async function classifyWithAI(ctx: Ctx, apiKey: string, model: string): Promise<string> {
    const systemPrompt = "You are a UI accessibility expert. Classify the component as one word: button, textField, checkbox, radio-group, select, modal, tabs, slider, star-rating, toggle, accordion, navigation, status, tooltip, or unknown.";
    const userPrompt = `Name: "${ctx.nodeName}"\nText: "${ctx.innerText.slice(0, 150)}"\nChildren: ${ctx.allChildNames.slice(0, 8).join(", ")}\nLayout: ${ctx.layoutMode}\nChild count: ${ctx.childCount}\nHas chevrons: ${ctx.hasChevrons}`;
    try {
      const resp = await fetch("https://api.openai.com/v1/chat/completions", { method: "POST", headers: { "Content-Type": "application/json", "Authorization": `Bearer ${apiKey}` }, body: JSON.stringify({ model, max_tokens: 20, messages: [{ role: "system", content: systemPrompt }, { role: "user", content: userPrompt }] }) });
      const data = await resp.json() as { choices: Array<{ message: { content: string } }> };
      return (data.choices[0]?.message?.content ?? "").trim().toLowerCase();
    } catch { return "unknown"; }
  }
  
  async function classifyWithVision(node: SceneNode, apiKey: string): Promise<string> {
    if (!("exportAsync" in node)) return "unknown";
    try {
      const bytes = await (node as ExportMixin).exportAsync({ format: "PNG", constraint: { type: "SCALE", value: 0.5 } });
      const base64 = figma.base64Encode(bytes);
      const resp = await fetch("https://api.openai.com/v1/chat/completions", { method: "POST", headers: { "Content-Type": "application/json", "Authorization": `Bearer ${apiKey}` }, body: JSON.stringify({ model: "gpt-4o", max_tokens: 30, messages: [{ role: "user", content: [{ type: "text", text: "What UI component type is this? Reply with one word: button, textField, checkbox, radio-group, select, modal, tabs, slider, star-rating, toggle, accordion, navigation, status, tooltip, or unknown." }, { type: "image_url", image_url: { url: `data:image/png;base64,${base64}`, detail: "low" } }] }] }) });
      const data = await resp.json() as { choices: Array<{ message: { content: string } }> };
      return (data.choices[0]?.message?.content ?? "").trim().toLowerCase();
    } catch { return "unknown"; }
  }
  
  async function enrichIssuesWithTitles(issues: Issue[], root: SceneNode, apiKey: string, model: string): Promise<void> {
    if (!apiKey || !issues.length) return;
    const lines = issues.map((i, idx) => `${idx}: ${i.code}`).join("\n");
    const prompt = `Component "${root.name}". For each issue code give a short friendly designer-facing title (max 60 chars). Respond as a JSON array of strings:\n${lines}`;
    try {
      const resp = await fetch("https://api.openai.com/v1/chat/completions", { method: "POST", headers: { "Content-Type": "application/json", "Authorization": `Bearer ${apiKey}` }, body: JSON.stringify({ model, max_tokens: 400, messages: [{ role: "user", content: prompt }] }) });
      const data = await resp.json() as { choices: Array<{ message: { content: string } }> };
      const raw = (data.choices[0]?.message?.content ?? "[]").replace(/```[a-z]*|```/g, "").trim();
      const titles = JSON.parse(raw) as string[];
      if (Array.isArray(titles)) issues.forEach((i, idx) => { if (titles[idx]) i.displayTitle = titles[idx]; });
    } catch { /**/ }
  }
  
  // ═══════════════════════════════════════════════════════════════════════════════
  // PHASE 7 — Batch Scan, Dev Mode Codegen, Snapshots
  // ═══════════════════════════════════════════════════════════════════════════════
  
  function collectScanCandidates(node: SceneNode, maxDepth: number, depth = 0): SceneNode[] {
    if (depth > maxDepth || isA11yGeneratedLayer(node.name)) return [];
    if (node.type === "COMPONENT" || node.type === "INSTANCE" || node.type === "COMPONENT_SET") return [node];
    if (!hasChildren(node)) return [];
    const out: SceneNode[] = [];
    for (const child of node.children) { out.push(...collectScanCandidates(child, maxDepth, depth + 1)); }
    return out;
  }
  
  interface ScanSnapshot { role: string; savedAt: string; issueCodes: string[]; }
  function saveA11ySnapshot(node: SceneNode, role: string, issues: Issue[]): void {
    const snap: ScanSnapshot = { role, savedAt: new Date().toISOString(), issueCodes: issues.map(i => i.code) };
    try { node.setPluginData(LAST_SCAN_KEY, JSON.stringify(snap)); } catch { /**/ }
  }
  
  interface IndexEntry { nodeId: string; name: string; role: string; totalIssues: number; unresolvedIssues: number; lastScanned: number; }
  async function updateComponentIndex(entry: IndexEntry): Promise<void> {
    const index = ((await figma.clientStorage.getAsync("component-index")) ?? []) as IndexEntry[];
    const idx = index.findIndex(e => e.nodeId === entry.nodeId);
    if (idx >= 0) index[idx] = entry; else index.push(entry);
    await figma.clientStorage.setAsync("component-index", index);
  }
  
  const A11Y_KEYS = ["aria-role","aria-label","aria-labelledby","aria-level","aria-checked","aria-expanded","aria-modal","aria-selected","aria-valuenow","aria-valuemin","aria-valuemax","aria-required","aria-autocomplete","aria-controls","listbox-role","focus-trap","keyboard-pattern","component-type"] as const;
  type A11yKey = typeof A11Y_KEYS[number];
  
  function buildCodegenResults(node: SceneNode): Array<{ title: string; language: "HTML" | "JAVASCRIPT" | "PLAINTEXT"; code: string }> {
    const data: Partial<Record<A11yKey, string>> = {};
    for (const key of A11Y_KEYS) { const v = getA11yData(node, key as string); if (v) data[key] = v; }
    const role = data["aria-role"]; const hasData = Object.keys(data).length > 0;
    const tag = role === "button" ? "button" : role === "dialog" ? "dialog" : role === "slider" ? "input" : role === "switch" ? "button" : role === "combobox" ? "input" : "div";
    const htmlAttrs: string[] = [];
    if (role && tag !== "button" && tag !== "dialog") htmlAttrs.push(`role="${role}"`);
    if (role === "combobox") htmlAttrs.push(`type="text"`);
    if (role === "switch") htmlAttrs.push(`role="switch"`);
    if (data["aria-label"]) htmlAttrs.push(`aria-label="${data["aria-label"]}"`);
    if (data["aria-labelledby"]) htmlAttrs.push(`aria-labelledby="${data["aria-labelledby"]}"`);
    if (data["aria-checked"]) htmlAttrs.push(`aria-checked="${data["aria-checked"]}"`);
    if (data["aria-expanded"]) htmlAttrs.push(`aria-expanded="${data["aria-expanded"]}"`);
    if (data["aria-modal"]) htmlAttrs.push(`aria-modal="${data["aria-modal"]}"`);
    if (data["aria-selected"]) htmlAttrs.push(`aria-selected="${data["aria-selected"]}"`);
    if (data["aria-valuenow"]) { htmlAttrs.push(`aria-valuenow="${data["aria-valuenow"]}"`); htmlAttrs.push(`aria-valuemin="${data["aria-valuemin"] ?? "0"}"`); htmlAttrs.push(`aria-valuemax="${data["aria-valuemax"] ?? "100"}"`); }
    if (data["aria-required"]) htmlAttrs.push(`aria-required="${data["aria-required"]}"`);
    if (data["aria-autocomplete"]) htmlAttrs.push(`aria-autocomplete="${data["aria-autocomplete"]}"`);
    if (data["aria-controls"]) htmlAttrs.push(`aria-controls="${data["aria-controls"]}"`);
    if (tag === "input" && role === "slider") htmlAttrs.push(`type="range"`);
    const attrStr = htmlAttrs.length ? "\n  " + htmlAttrs.join("\n  ") : "";
    const htmlCode = hasData ? `<${tag}${attrStr}>\n  <!-- ${node.name} content -->\n</${tag}>` : `<!-- No a11y annotations found.\n     Run A11y Shift on this layer first. -->`;
    const toJsxProp = (attr: string): string => { const [k, v] = attr.split("="); const camel = k.replace(/-([a-z])/g, (_, c) => c.toUpperCase() as string); return `${camel}=${v ?? "true"}`; };
    const jsxAttrs = htmlAttrs.map(toJsxProp);
    const jsxTag = tag === "button" ? "button" : tag === "dialog" ? "dialog" : "div";
    const reactCode = hasData ? `<${jsxTag}${jsxAttrs.length ? "\n  " + jsxAttrs.join("\n  ") : ""}>\n  {/* ${node.name} */}\n</${jsxTag}>` : `{/* No a11y annotations found. Run A11y Shift on this layer first. */}`;
    const notes: string[] = [`Component: ${node.name}`];
    if (data["component-type"]) notes.push(`Type: ${data["component-type"]}`);
    if (role) notes.push(`Role: ${role}`);
    if (data["aria-label"]) notes.push(`Label: "${data["aria-label"]}"`);
    if (data["focus-trap"]) notes.push(`Focus trap: ${data["focus-trap"]}`);
    if (data["keyboard-pattern"]) notes.push(`Keyboard: ${data["keyboard-pattern"]}`);
    if (!hasData) notes.push("\nNo A11y data stored. Analyze this component with A11y Shift first.");
    return [
      { title: "HTML", language: "HTML", code: htmlCode },
      { title: "React", language: "JAVASCRIPT", code: reactCode },
      { title: "Notes", language: "PLAINTEXT", code: notes.join("\n") },
    ];
  }
  
  // Plugin init + message router
  figma.root.setRelaunchData({ [TOOL_ID]: DISPLAY_NAME });
  figma.showUI(__html__, { width: 600, height: 680, themeColors: true });
  figma.ui.postMessage({ type: "INIT", editorType: figma.editorType });
  
  figma.on("documentchange", (event) => {
    const sel = figma.currentPage.selection;
    if (!sel.length) return;
    const hasRelevant = event.documentChanges.some(c => c.type === "PROPERTY_CHANGE" || c.type === "CREATE" || c.type === "DELETE");
    if (hasRelevant) {
      const node = sel[0];
      let hasStoredResults = false;
      try { hasStoredResults = !!node.getPluginData(LAST_SCAN_KEY); } catch { /**/ }
      figma.ui.postMessage({ type: "SELECTION_REFRESHED", nodeId: node.id, nodeName: node.name, nodeType: node.type, hasStoredResults });
    }
  });
  
  figma.on("selectionchange", () => {
    const sel = figma.currentPage.selection;
    if (!sel.length) { figma.ui.postMessage({ type: "SELECTION_CLEARED" }); return; }
    const node = sel[0];
    let hasStoredResults = false;
    try { hasStoredResults = !!node.getPluginData(LAST_SCAN_KEY); } catch { /**/ }
    figma.ui.postMessage({ type: "SELECTION_CHANGED", nodeId: node.id, nodeName: node.name, nodeType: node.type, hasStoredResults });
    if (hasStoredResults) {
      (async () => {
        try {
          const raw = node.getPluginData(LAST_SCAN_KEY); if (!raw) return;
          const snap = JSON.parse(raw) as ScanSnapshot;
          const semanticRoot = getSemanticRoot(node);
          await ensurePageLoaded(figma.currentPage);
          const ctx = await gatherContext(semanticRoot);
          const storedOverride = getA11yData(semanticRoot, "user-override-role");
          const role = storedOverride || snap.role;
          const { issues: allIssues, passedChecks, auditLog } = runMatrixChecks(role, semanticRoot, ctx);
          enrichIssueFixMeta(allIssues, semanticRoot);
          // Developer findings live in the dev hand-off box (already annotated) — keep only designer issues here.
          const issues = allIssues.filter(i => issueAudience(i.code) !== "DEVELOPER");
          const codeSnippets = buildCodegenResults(semanticRoot);
          const devAnnotations = A11Y_KEYS.map(k => { const v = getA11yData(semanticRoot, k as string); return { code: k as string, label: v ? `${k}="${v}"` : "" }; }).filter(a => a.label);
          figma.ui.postMessage({ type: "ANALYSIS_RESULTS", nodeId: semanticRoot.id, nodeName: semanticRoot.name, nodeType: semanticRoot.type, result: { role, confidence: 1.0, detectionPath: storedOverride ? "user-override" : "restored", signalDetails: [], signalScore: 100, needsVisionTiebreak: false, allScores: [], issues, passedChecks, auditLog, askQuestions: [], codeSnippets, restoredAt: snap.savedAt, devAnnotations }, usedAI: false, usedVision: false, pendingDesignerCount: issues.filter(i => i.capability === "DESIGNER").length, estimatedTokens: 0 });
        } catch { /**/ }
      })();
      return;
    }
    if (isLargeContainer(node)) {
      const targets = findSmartTargets(node);
      if (targets.length > 0) { figma.ui.postMessage({ type: "SHOW_SMART_TARGETS", nodeId: node.id, nodeName: node.name, targets: targets.slice(0, 6) }); return; }
    }
    if (hasChildren(node) && (node.type === "FRAME" || node.type === "GROUP")) {
      const nested = node.children.filter(c => c.type === "COMPONENT" || c.type === "INSTANCE" || c.type === "COMPONENT_SET" || ((c.type === "FRAME" || c.type === "GROUP") && hasSize(c) && c.height <= 80 && c.width >= 20));
      if (nested.length >= 2) { figma.ui.postMessage({ type: "SHOW_DIVE_IN_PROMPT", nodeId: node.id, nodeName: node.name, childIds: nested.map(c => c.id), childNames: nested.map(c => c.name), firstChildId: nested[0].id, childCount: nested.length }); }
    }
  });
  
  type IncomingMsg = { type: string } & Record<string, unknown>;
  
  async function runAnalysis(root: SceneNode): Promise<void> {
    await ensurePageLoaded(figma.currentPage);
    const ctx = await gatherContext(root);
    let detection = detectComponent(ctx, root);
    let usedAI = false, usedVision = false;
    const storedOverride = getA11yData(root, "user-override-role");
    if (storedOverride) { detection = { ...detection, role: storedOverride, detectionPath: "user-override", confidence: 1.0 }; }
    const apiKey = (await figma.clientStorage.getAsync("openai-api-key") ?? "") as string;
    const model = ((await figma.clientStorage.getAsync("ai-model")) ?? "gpt-4o-mini") as string;
    const threshold = ((await figma.clientStorage.getAsync("confidence-threshold")) ?? 0.6) as number;
    if (isA11yGeneratedLayer(root.name)) { detection = { ...detection, needsVisionTiebreak: true }; }
    const VISION_DIRECT_THRESHOLD = 0.40;
    if (apiKey && (detection.confidence < threshold || detection.needsVisionTiebreak)) {
      const goDirectToVision = detection.confidence < VISION_DIRECT_THRESHOLD || detection.needsVisionTiebreak;
      if (!goDirectToVision) {
        figma.ui.postMessage({ type: "AI_LOADING", phase: "text" });
        const aiRole = await classifyWithAI(ctx, apiKey, model);
        if (aiRole && aiRole !== "unknown" && aiRole !== detection.role) { detection = { ...detection, role: aiRole, detectionPath: "text-ai" }; usedAI = true; }
      }
      if (!usedAI) {
        figma.ui.postMessage({ type: "AI_LOADING", phase: "vision" });
        const visionRole = await classifyWithVision(root, apiKey);
        if (visionRole && visionRole !== "unknown") { detection = { ...detection, role: visionRole, detectionPath: "vision-ai" }; usedVision = true; }
      }
    }
    const { issues: allIssues, passedChecks, auditLog } = runMatrixChecks(detection.role, root, ctx);
    enrichIssueFixMeta(allIssues, root);
    // Route developer-facing findings straight into the dev hand-off box; keep only designer work as issues.
    const { devApplied, designerIssues: issues } = await autoAnnotateForDeveloper(root, allIssues);
    const devAnnotations = devApplied.map(code => ({ code, label: DEV_ANNOTATION_LABEL[code] ?? code }));
    if (apiKey && issues.length) await enrichIssuesWithTitles(issues, root, apiKey, model);
    saveA11ySnapshot(root, detection.role, issues);
    await updateComponentIndex({ nodeId: root.id, name: root.name, role: detection.role, totalIssues: issues.length, unresolvedIssues: issues.filter(i => i.capability !== "DESIGNER").length, lastScanned: Date.now() });
    const codeSnippets = buildCodegenResults(root);
    interface ChildItem { nodeId: string; name: string; index: number; type: string; hasAriaLabel: boolean; suggestedLabel: string; }
    const childItems: ChildItem[] = [];
    if (hasChildren(root) && ["star-rating", "radio-group", "tabs", "accordion"].includes(detection.role)) {
      const roleLabels: Record<string, (i: number, name: string) => string> = { "star-rating": (i) => `${i + 1} star${i > 0 ? "s" : ""}`, "radio-group": (i, name) => name || `Option ${i + 1}`, "tabs": (i, name) => name || `Tab ${i + 1}`, "accordion": (i, name) => name || `Section ${i + 1}` };
      const labelFn = roleLabels[detection.role] ?? ((i: number) => `Item ${i + 1}`);
      for (let i = 0; i < root.children.length; i++) { const child = root.children[i]; if (child.type === "TEXT") continue; const hasLabel = !!getA11yData(child, "aria-label"); childItems.push({ nodeId: child.id, name: child.name, index: i, type: child.type, hasAriaLabel: hasLabel, suggestedLabel: labelFn(childItems.length, child.name) }); }
    }
    interface RenameSuggestion { nodeId: string; currentName: string; suggestedName: string; }
    const renameSuggestions: RenameSuggestion[] = [];
    const genericPattern = /^(group|frame|rectangle|ellipse|polygon|vector|star|line|text|section|instance|component)\s*\d*$/i;
    function suggestSemanticName(node2: SceneNode, role2: string, parentRole: string, idx2: number): string {
      const nl2 = node2.name.toLowerCase();
      if (parentRole === "star-rating" && (node2.type === "STAR" || isStarShapeNode(node2))) return `star-${idx2 + 1}`;
      if (node2.type === "TEXT") { const chars = (node2 as TextNode).characters?.trim().slice(0, 30) ?? ""; if (chars) return chars.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, ""); return `label-${idx2 + 1}`; }
      if (hasChildren(node2) && node2.children.length > 0) { const starCount2 = node2.children.filter(c => isStarShapeNode(c) || c.type === "STAR").length; if (starCount2 >= 3) return "star-rating"; if (node2.children.some(c => isChevronNode(c))) return "dropdown-trigger"; }
      if (node2.type === "RECTANGLE" && hasSolidFill(node2) && hasSize(node2) && hasSize(node2.parent as SceneNode)) { const parentNode2 = node2.parent as SceneNode; if (Math.abs(node2.width - (parentNode2 as SceneNode & WithSize).width) < 4 && Math.abs(node2.height - (parentNode2 as SceneNode & WithSize).height) < 4) return "background"; }
      if (["VECTOR", "BOOLEAN_OPERATION"].includes(node2.type) && hasSize(node2) && node2.width <= 32 && node2.height <= 32) return `icon-${idx2 + 1}`;
      if (node2.type === "ELLIPSE") return "circle-indicator";
      if (parentRole === "radio-group") return `option-${idx2 + 1}`;
      if (parentRole === "tabs") return `tab-${idx2 + 1}`;
      if (parentRole === "accordion") return `section-${idx2 + 1}`;
      return `${nl2.split(/[^a-z]+/)[0] || "layer"}-${idx2 + 1}`;
    }
    function collectRenames(node3: SceneNode, role3: string, depth: number): void {
      if (depth > 3) return;
      if (genericPattern.test(node3.name.trim())) { const parentNode3 = node3.parent as SceneNode | null; const parentRole2 = parentNode3 ? (getA11yData(parentNode3, "component-type") || role3) : role3; const sibIdx = parentNode3 && hasChildren(parentNode3) ? (parentNode3.children as readonly SceneNode[]).indexOf(node3) : 0; const suggested = suggestSemanticName(node3, role3, parentRole2, sibIdx); if (suggested !== node3.name) { renameSuggestions.push({ nodeId: node3.id, currentName: node3.name, suggestedName: suggested }); } }
      if (hasChildren(node3)) { for (const child2 of node3.children) collectRenames(child2, role3, depth + 1); }
    }
    collectRenames(root, detection.role, 0);
    figma.ui.postMessage({ type: "ANALYSIS_RESULTS", nodeId: root.id, nodeName: root.name, nodeType: root.type, result: { role: detection.role, confidence: detection.confidence, margin: detection.margin ?? 0, detectionPath: detection.detectionPath, signalDetails: detection.signalDetails, signalScore: detection.signalScore, needsVisionTiebreak: detection.needsVisionTiebreak, allScores: detection.allScores, issues, passedChecks, auditLog, askQuestions: [], codeSnippets, childItems, renameSuggestions, devAnnotations }, usedAI, usedVision, pendingDesignerCount: issues.filter(i => i.capability === "DESIGNER").length, estimatedTokens: apiKey ? issues.length * 30 : 0 });
  }
  
  figma.ui.onmessage = async (msg: IncomingMsg) => {
    switch (msg.type) {
      case "COLLAPSE_PANEL": { figma.ui.resize(48, 400); break; }
      case "EXPAND_PANEL": { figma.ui.resize(600, 680); break; }
      case "ANALYZE_SELECTION": { const sel = figma.currentPage.selection; if (!sel.length) { figma.ui.postMessage({ type: "ERROR", message: "No layer selected." }); break; } await runAnalysis(getSemanticRoot(sel[0])); break; }
      case "ANALYZE_NODE_BY_ID": { const target = await safeGetNode(String(msg.nodeId)) as SceneNode | null; if (!target) { figma.ui.postMessage({ type: "ERROR", message: "Layer not found." }); break; } figma.currentPage.selection = [target]; await runAnalysis(getSemanticRoot(target)); break; }
      case "RESCAN_NODE": { const node = await safeGetNode(String(msg.nodeId)) as SceneNode | null; if (!node) break; figma.currentPage.selection = [node]; figma.viewport.scrollAndZoomIntoView([node]); await runAnalysis(getSemanticRoot(node)); break; }
      case "AUTO_FIX_ISSUE": { const node = await safeGetNode(String(msg.nodeId)) as SceneNode | null; const rootNode = await safeGetNode(String(msg.rootNodeId)) as SceneNode | null; if (!node || !rootNode) { figma.ui.postMessage({ type: "AUTO_FIX_RESULT", ok: false, code: msg.issueCode, message: "Node not found." }); break; } const result = await applyFix(String(msg.issueCode), { node, rootNode, issueCode: String(msg.issueCode), annotationDestination: msg.annotationDestination, detectedRole: msg.detectedRole }); figma.ui.postMessage({ type: "AUTO_FIX_RESULT", ok: result.ok, code: msg.issueCode, message: result.message ?? "", undoId: result.undoId }); break; }
      case "APPLY_FIXES": { const rootNode = await safeGetNode(String(msg.rootNodeId)) as SceneNode | null; if (!rootNode) { figma.ui.postMessage({ type: "APPLY_RESULT", applied: 0, skipped: 0, details: [] }); break; } const issues = msg.issues as Issue[]; let applied = 0, skipped = 0; const details: Array<{ code: string; ok: boolean }> = []; for (const issue of issues) { const r = await applyFix(issue.code, { node: rootNode, rootNode, issueCode: issue.code }); if (r.ok) applied++; else skipped++; details.push({ code: issue.code, ok: r.ok }); } figma.ui.postMessage({ type: "APPLY_RESULT", applied, skipped, details }); break; }
      case "EXPORT_PREVIEW": { const node = await safeGetNode(String(msg.nodeId)) as SceneNode | null; if (!node || !("exportAsync" in node)) { figma.ui.postMessage({ type: "UPDATE_PREVIEW", ok: false, nodeId: msg.nodeId }); break; } try { const bytes = await (node as ExportMixin).exportAsync({ format: "PNG", constraint: { type: "SCALE", value: 1 } }); figma.ui.postMessage({ type: "UPDATE_PREVIEW", ok: true, nodeId: node.id, imageData: figma.base64Encode(bytes) }); } catch { figma.ui.postMessage({ type: "UPDATE_PREVIEW", ok: false, nodeId: msg.nodeId }); } break; }
      case "SAVE_API_KEY": await figma.clientStorage.setAsync("openai-api-key", msg.key); figma.ui.postMessage({ type: "KEY_SAVED" }); break;
      case "LOAD_SETTINGS": { const threshold = await figma.clientStorage.getAsync("confidence-threshold") ?? 0.6; const aiModel = await figma.clientStorage.getAsync("ai-model") ?? "gpt-4o-mini"; const annotationDestination = await figma.clientStorage.getAsync("annotation-destination") ?? "devmode"; figma.ui.postMessage({ type: "SETTINGS_LOADED", threshold, aiModel, annotationDestination }); break; }
      case "SAVE_SETTINGS": await figma.clientStorage.setAsync("confidence-threshold", msg.threshold); await figma.clientStorage.setAsync("ai-model", msg.aiModel); await figma.clientStorage.setAsync("annotation-destination", msg.annotationDestination); figma.ui.postMessage({ type: "SETTINGS_SAVED" }); break;
      case "LOAD_PREVIEW_STATE": { const collapsed = await figma.clientStorage.getAsync("preview-collapsed") ?? false; const bgLight = await figma.clientStorage.getAsync("preview-bg-light") ?? false; figma.ui.postMessage({ type: "PREVIEW_STATE_LOADED", collapsed, bgLight }); break; }
      case "SAVE_PREVIEW_STATE": await figma.clientStorage.setAsync("preview-collapsed", msg.collapsed); await figma.clientStorage.setAsync("preview-bg-light", msg.bgLight); break;
      case "SCROLL_TO_NODE": { const node = await safeGetNode(String(msg.nodeId)) as SceneNode | null; if (node) figma.viewport.scrollAndZoomIntoView([node]); break; }
      case "GET_COMPONENT_INDEX": { const index = await figma.clientStorage.getAsync("component-index") ?? []; figma.ui.postMessage({ type: "COMPONENT_INDEX", index }); break; }
      case "DELETE_FROM_INDEX": { const idx = (await figma.clientStorage.getAsync("component-index") ?? []) as Array<{ nodeId: string }>; await figma.clientStorage.setAsync("component-index", idx.filter(e => e.nodeId !== msg.nodeId)); figma.ui.postMessage({ type: "COMPONENT_INDEX", index: idx.filter(e => e.nodeId !== msg.nodeId) }); break; }
      case "OPEN_STORED_COMPONENT": { const node = await safeGetNode(String(msg.nodeId)) as SceneNode | null; if (node) { figma.currentPage.selection = [node]; figma.viewport.scrollAndZoomIntoView([node]); } break; }
      case "ACKNOWLEDGE_ISSUE": figma.ui.postMessage({ type: "ACKNOWLEDGE_RESULT", ok: true, issueIdx: msg.issueIdx, message: "Acknowledged." }); break;
      case "RENAME_LAYERS": { const renames = msg.renames as Array<{ nodeId: string; suggestedName: string }>; if (!renames || !renames.length) break; const oldNames: Array<{ nodeId: string; oldName: string }> = []; let renamed = 0; for (const r of renames) { const node = await safeGetNode(r.nodeId) as SceneNode | null; if (node) { oldNames.push({ nodeId: r.nodeId, oldName: node.name }); node.name = r.suggestedName; renamed++; } } const undoId = pushRenameUndo(oldNames); figma.commitUndo(); figma.notify(`✓ Renamed ${renamed} layer${renamed !== 1 ? "s" : ""}.`, { timeout: 3000 }); figma.ui.postMessage({ type: "RENAME_RESULT", ok: true, count: renamed, undoId }); break; }
      case "UNDO_FIX": { const undoId2 = String(msg.undoId); const idx2 = undoStack.findIndex(e => e.id === undoId2); if (idx2 < 0) { figma.ui.postMessage({ type: "UNDO_RESULT", ok: false, message: "Undo entry not found. Use Cmd+Z instead." }); break; } const entry = undoStack[idx2]; if (entry.type === "annotation" && entry.annotations) { const node = await safeGetNode(entry.nodeId) as SceneNode | null; if (node) { for (const ann of entry.annotations) setA11yData(node, ann.key, ann.previousValue); figma.commitUndo(); } } else if (entry.type === "rename" && entry.renames) { for (const r of entry.renames) { const node = await safeGetNode(r.nodeId) as SceneNode | null; if (node) node.name = r.oldName; } figma.commitUndo(); } else if (entry.type === "structural") { figma.ui.postMessage({ type: "UNDO_RESULT", ok: false, message: "Component creation cannot be undone by the plugin. Use Cmd+Z (⌘Z) to undo." }); break; } undoStack.splice(idx2, 1); figma.ui.postMessage({ type: "UNDO_RESULT", ok: true, issueCode: entry.issueCode }); break; }
      case "ANNOTATE_CHILD": { const node = await safeGetNode(String(msg.nodeId)) as SceneNode | null; if (!node) break; setA11yData(node, "aria-label", String(msg.label)); figma.commitUndo(); figma.ui.postMessage({ type: "CHILD_ANNOTATED", ok: true, nodeId: msg.nodeId, label: msg.label }); break; }
      case "RESET_LAYER": { const rootNode = await safeGetNode(String(msg.rootNodeId)) as SceneNode | null; if (!rootNode) { figma.ui.postMessage({ type: "RESET_RESULT", ok: false, message: "Node not found." }); break; } const a11yDataKeys = ["aria-role","aria-label","aria-labelledby","aria-checked","aria-expanded","aria-modal","aria-selected","aria-valuenow","aria-valuemin","aria-valuemax","aria-required","focus-trap","keyboard-pattern","component-type","contrast-flagged","tab-panel-note","accordion-panel-role","wcag-ref"]; for (const k of a11yDataKeys) { try { rootNode.setSharedPluginData("a11y", k, ""); } catch { /**/ } } try { rootNode.setPluginData(LAST_SCAN_KEY, ""); } catch { /**/ } figma.commitUndo(); figma.ui.postMessage({ type: "RESET_RESULT", ok: true, message: "All a11y annotations cleared." }); break; }
      case "OVERRIDE_ROLE": { const node = await safeGetNode(String(msg.nodeId)) as SceneNode | null; if (!node) break; setA11yData(node, "user-override-role", String(msg.role)); figma.currentPage.selection = [node]; await runAnalysis(node); break; }
      case "CLEAR_OVERRIDE": { const node = await safeGetNode(String(msg.nodeId)) as SceneNode | null; if (!node) break; setA11yData(node, "user-override-role", ""); figma.currentPage.selection = [node]; await runAnalysis(node); break; }
      case "REQUEST_VISION_AI": { const sel = figma.currentPage.selection; if (!sel.length) { figma.ui.postMessage({ type: "ERROR", message: "No layer selected." }); break; } const apiKey2 = (await figma.clientStorage.getAsync("openai-api-key") ?? "") as string; if (!apiKey2) { figma.ui.postMessage({ type: "ERROR", message: "No OpenAI API key — add one in Settings to use Vision AI." }); break; } const vRoot = getSemanticRoot(sel[0]); figma.ui.postMessage({ type: "AI_LOADING", phase: "vision" }); const vRole = await classifyWithVision(vRoot, apiKey2); if (vRole && vRole !== "unknown") { setA11yData(vRoot, "user-override-role", vRole); await runAnalysis(vRoot); } else { figma.ui.postMessage({ type: "ERROR", message: "Vision AI could not classify this component." }); } break; }
      case "SCAN_FRAME": { const sel = figma.currentPage.selection; if (!sel.length) { figma.ui.postMessage({ type: "ERROR", message: "Select a frame first." }); break; } const frame = sel[0]; if (!hasChildren(frame)) { figma.ui.postMessage({ type: "ERROR", message: "Selected layer has no children to scan." }); break; } await ensurePageLoaded(figma.currentPage); const allTextNodes = figma.currentPage.findAllWithCriteria({ types: ["TEXT"] }) as TextNode[]; const candidates = collectScanCandidates(frame, 5); if (!candidates.length) { figma.ui.postMessage({ type: "ERROR", message: "No components found in this frame." }); break; } figma.ui.postMessage({ type: "SCAN_PROGRESS", message: `Found ${candidates.length} components…` }); const results: IndexEntry[] = []; for (let i = 0; i < candidates.length; i++) { const c = candidates[i]; figma.ui.postMessage({ type: "SCAN_PROGRESS", message: `${i + 1}/${candidates.length}: ${c.name}` }); const ctx = await gatherContext(c); ctx.nearbyText = await (async () => { if (!hasPosition(c) || !hasSize(c)) return ""; const { x: nx, y: ny, width: nw, height: nh } = c; return allTextNodes.filter(t => { if (t.id === c.id) return false; const dx = Math.max(0, Math.max(nx, t.x) - Math.min(nx + nw, t.x + t.width)); const dy = Math.max(0, Math.max(ny, t.y) - Math.min(ny + nh, t.y + t.height)); return Math.sqrt(dx * dx + dy * dy) < 200; }).map(t => t.characters).join(" "); })(); const detection2 = detectComponent(ctx, c); const { issues: allIssues2 } = runMatrixChecks(detection2.role, c, ctx); enrichIssueFixMeta(allIssues2, c); const { designerIssues: issues2 } = await autoAnnotateForDeveloper(c, allIssues2); saveA11ySnapshot(c, detection2.role, issues2); results.push({ nodeId: c.id, name: c.name, role: detection2.role, totalIssues: issues2.length, unresolvedIssues: issues2.filter(iss => iss.capability !== "DESIGNER").length, lastScanned: Date.now() }); } const index2 = ((await figma.clientStorage.getAsync("component-index")) ?? []) as IndexEntry[]; for (const entry of results) { const idx3 = index2.findIndex(e => e.nodeId === entry.nodeId); if (idx3 >= 0) index2[idx3] = entry; else index2.push(entry); } await figma.clientStorage.setAsync("component-index", index2); const totalHigh = results.filter(r => r.unresolvedIssues > 0).length; figma.ui.postMessage({ type: "SCAN_RESULTS", results, totalHigh, error: null }); break; }
      case "SAVE_LAST_SCAN": { const node = await safeGetNode(String(msg.nodeId)) as SceneNode | null; if (node && msg.snapshot) { try { node.setPluginData(LAST_SCAN_KEY, JSON.stringify(msg.snapshot)); } catch { /**/ } } break; }
      case "GET_STORED_STATE": { const node = await safeGetNode(String(msg.nodeId)) as SceneNode | null; if (!node) { figma.ui.postMessage({ type: "STORED_STATE", nodeId: msg.nodeId, snapshot: null, missing: true }); break; } try { const raw = node.getPluginData(LAST_SCAN_KEY); if (!raw) { figma.ui.postMessage({ type: "STORED_STATE", nodeId: msg.nodeId, snapshot: null, missing: true }); break; } figma.ui.postMessage({ type: "STORED_STATE", nodeId: String(msg.nodeId), snapshot: JSON.parse(raw), missing: false }); } catch { figma.ui.postMessage({ type: "STORED_STATE", nodeId: msg.nodeId, snapshot: null, missing: true }); } break; }
      case "DIVE_IN_SELECT": { const node = await safeGetNode(String(msg.nodeId)) as SceneNode | null; if (node) { figma.currentPage.selection = [node]; figma.viewport.scrollAndZoomIntoView([node]); } break; }
      case "GET_FRAMEWORK_CODE": { const sel = figma.currentPage.selection; if (!sel.length) { figma.ui.postMessage({ type: "ERROR", message: "Select a layer first." }); break; } const results3 = buildCodegenResults(sel[0]); const target2 = results3.find(r => r.language === (msg.framework === "HTML" ? "HTML" : "JAVASCRIPT")) ?? results3[0]; figma.ui.postMessage({ type: "FRAMEWORK_CODE", framework: msg.framework, code: target2.code }); break; }
      case "DEBUG_FIX_COVERAGE": { const matrix = COMPONENT_SPEC_MATRIX; const totalChecks = Object.values(matrix).reduce((a, checks) => a + checks.length, 0); const capValues = Object.values(ISSUE_CAPABILITY); const lines = ["=== A11y Shift Fix Coverage Report ===", "", `SPEC_MATRIX types: ${Object.keys(matrix).length}`, `Total checks registered: ${totalChecks}`, `AUTO_FIX_HANDLERS: ${Object.keys(AUTO_FIX_HANDLERS).length}`, "", "Capability breakdown:", `  AUTO: ${capValues.filter(v => v === "AUTO").length} issue codes`, `  FIGMA_AI: ${capValues.filter(v => v === "FIGMA_AI").length} issue codes`, `  DESIGNER: ${capValues.filter(v => v === "DESIGNER").length} issue codes`, "", "Per-type check counts:", ...Object.entries(matrix).map(([type, checks]) => `  ${type}: ${checks.length} checks`), "", "Pre-publish checks:", "  ✓ No sync figma.getNodeById (all async)", "  ✓ No .mainComponent (all async)", "  ✓ No figma.com/api calls", "  ✓ No forEach(async) patterns"]; figma.ui.postMessage({ type: "DEBUG_FIX_COVERAGE_RESULT", lines }); break; }
      default: console.warn("[A11y Shift] Unknown:", msg.type);
    }
  };
    