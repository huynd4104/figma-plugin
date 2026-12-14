/// <reference types="@figma/plugin-typings" />
import { Operation, OPERATIONS } from "../../shared/protocol.js";
import { HandlerContext } from "../context.js";

import { create } from "./create.js";
import { getSlides, createSlide } from "./surfaces.js";
import {
  modify,
  deleteNode,
  move,
  resize,
  group,
  ungroup,
  flatten,
  setSelection,
  zoomToFit,
} from "./write.js";
import { clone } from "./clone.js";
import {
  setupTokens,
  applyVariable,
  createVariable,
  updateVariable,
  renameVariable,
  deleteVariable,
  exportTokens,
  importTokens,
  setVariableMode,
} from "./tokens.js";
import { getAnnotations, setAnnotations } from "./annotations.js";
import { findUsages } from "./usages.js";
import { setText } from "./text.js";
import { loadIcon, loadImage, createPage, setCurrentPage, createOverlay } from "./assets.js";
import {
  getDocumentInfo,
  getSelection,
  getDesignContext,
  getNode,
  getNodes,
  searchNodes,
  scanTextNodes,
  scanNodesByTypes,
  getStyles,
  getVariables,
  getComponents,
  getFonts,
  readSelection,
} from "./read.js";
import {
  getComponent,
  getLibraryComponent,
  getDesignSystemKit,
  generateDesignMd,
  designFingerprint,
} from "./design-system.js";
import { screenshot, exportNode } from "./export.js";
import { layoutAudit } from "./audit.js";
import {
  setSelectionColors,
  setGradient,
  setEffects,
  setReactions,
} from "./paint-edit.js";
import { setupTextStyles, setTextStyle, setupEffectStyles } from "./styles.js";
import { deletePage, deleteStyle, deleteUnusedStyles } from "./cleanup.js";
import {
  findComponent,
  getInstanceOverrides,
  findOrCreateComponent,
  componentize,
  createVariants,
  arrangeComponentSet,
  setComponentDescription,
  addComponentProperty,
  editComponentProperty,
  deleteComponentProperty,
  instantiate,
  setInstanceProperties,
  setInstanceOverrides,
  swapComponent,
  exposeNestedInstance,
  detachInstance,
  resetInstanceOverrides,
  exportComponentMap,
  checkComponentMap,
} from "./components.js";
import { a11yAudit, auditDesignSystem, applyDesignSystem, responsiveAudit } from "./quality.js";

export type Handler = (ctx: HandlerContext) => Promise<unknown>;

/**
 * The registry is keyed by every Operation in OPERATIONS. A completeness check
 * below guarantees the plugin cannot silently drop an op the protocol declares.
 * `batch` is registered by main.ts (it needs the dispatcher itself), so it maps
 * to a placeholder here and is overridden at wire-up.
 */
export const HANDLERS: Record<Operation, Handler> = {
  // reads
  get_document_info: getDocumentInfo,
  get_selection: getSelection,
  get_design_context: getDesignContext,
  get_node: getNode,
  get_nodes: getNodes,
  search_nodes: searchNodes,
  scan_text_nodes: scanTextNodes,
  scan_nodes_by_types: scanNodesByTypes,
  get_styles: getStyles,
  get_variables: getVariables,
  get_components: getComponents,
  get_component: getComponent,
  get_library_component: getLibraryComponent,
  get_design_system_kit: getDesignSystemKit,
  generate_design_md: generateDesignMd,
  design_fingerprint: designFingerprint,
  screenshot: screenshot,
  export_node: exportNode,
  get_fonts: getFonts,
  export_tokens: exportTokens,
  layout_audit: layoutAudit,
  read_selection: readSelection,
  find_component: findComponent,
  get_instance_overrides: getInstanceOverrides,
  a11y_audit: a11yAudit,
  audit_design_system: auditDesignSystem,
  export_component_map: exportComponentMap,
  check_component_map: checkComponentMap,
  get_slides: getSlides,
  get_annotations: getAnnotations,
  find_usages: findUsages,
  // writes
  create: create,
  modify: modify,
  delete: deleteNode,
  clone: clone,
  move: move,
  resize: resize,
  group: group,
  ungroup: ungroup,
  flatten: flatten,
  batch: async () => {
    throw new Error("batch handler must be provided by the dispatcher");
  },
  setup_tokens: setupTokens,
  setup_text_styles: setupTextStyles,
  set_text_style: setTextStyle,
  setup_effect_styles: setupEffectStyles,
  apply_variable: applyVariable,
  create_variable: createVariable,
  update_variable: updateVariable,
  rename_variable: renameVariable,
  delete_variable: deleteVariable,
  delete_page: deletePage,
  delete_style: deleteStyle,
  delete_unused_styles: deleteUnusedStyles,
  import_tokens: importTokens,
  set_text: setText,
  load_icon: loadIcon,
  load_image: loadImage,
  create_page: createPage,
  set_current_page: setCurrentPage,
  create_overlay: createOverlay,
  set_selection: setSelection,
  zoom_to_fit: zoomToFit,
  // composite edit-in-place ops
  set_selection_colors: setSelectionColors,
  set_gradient: setGradient,
  set_effects: setEffects,
  set_reactions: setReactions,
  set_variable_mode: setVariableMode,
  set_annotations: setAnnotations,
  // components and instances
  find_or_create_component: findOrCreateComponent,
  componentize: componentize,
  create_variants: createVariants,
  arrange_component_set: arrangeComponentSet,
  set_component_description: setComponentDescription,
  add_component_property: addComponentProperty,
  edit_component_property: editComponentProperty,
  delete_component_property: deleteComponentProperty,
  instantiate: instantiate,
  set_instance_properties: setInstanceProperties,
  set_instance_overrides: setInstanceOverrides,
  swap_component: swapComponent,
  expose_nested_instance: exposeNestedInstance,
  detach_instance: detachInstance,
  reset_instance_overrides: resetInstanceOverrides,
  apply_design_system: applyDesignSystem,
  responsive_audit: responsiveAudit,
  create_slide: createSlide,
};

/** Compile-time-ish safety net: every declared op has a handler. */
export function assertRegistryComplete(): string[] {
  const missing: string[] = [];
  for (const op of OPERATIONS) {
    if (typeof HANDLERS[op] !== "function") missing.push(op);
  }
  return missing;
}
