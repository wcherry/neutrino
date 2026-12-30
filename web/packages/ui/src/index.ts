// Design tokens (CSS, not re-exported as JS)
// Import the CSS entry from 'packages/ui/src/styles/index.css'

// Primitives
export { Button } from './components/primitives/Button';
export type { ButtonProps, ButtonVariant, ButtonSize } from './components/primitives/Button';

export { Text } from './components/primitives/Text';
export type { TextProps, TextSize, TextWeight, TextColor, TextLeading, TextAs } from './components/primitives/Text';

export { Heading } from './components/primitives/Heading';
export type { HeadingProps, HeadingLevel, HeadingSize, HeadingColor, HeadingWeight } from './components/primitives/Heading';

export { Link } from './components/primitives/Link';
export type { LinkProps, LinkVariant } from './components/primitives/Link';

export { Divider } from './components/primitives/Divider';
export type { DividerProps, DividerOrientation, DividerSpacing } from './components/primitives/Divider';

export { Badge } from './components/primitives/Badge';
export type { BadgeProps, BadgeVariant, BadgeSize } from './components/primitives/Badge';

export { Avatar } from './components/primitives/Avatar';
export type { AvatarProps, AvatarSize, AvatarStatus } from './components/primitives/Avatar';
export { TeamAvatar } from './components/primitives/TeamAvatar';
export type { TeamAvatarProps, TeamAvatarSize } from './components/primitives/TeamAvatar';

// Inputs
export { Chip } from './components/inputs/Chip';
export type { ChipProps } from './components/inputs/Chip';

export { TextInput } from './components/inputs/TextInput';
export type { TextInputProps, TextInputSize } from './components/inputs/TextInput';

export { Textarea } from './components/inputs/Textarea';
export type { TextareaProps } from './components/inputs/Textarea';

export { Select } from './components/inputs/Select';
export type { SelectProps, SelectOption, SelectSize } from './components/inputs/Select';

export { Checkbox } from './components/inputs/Checkbox';
export type { CheckboxProps } from './components/inputs/Checkbox';

export { Radio, RadioGroup } from './components/inputs/Radio';
export type { RadioProps, RadioGroupProps } from './components/inputs/Radio';

export { Toggle } from './components/inputs/Toggle';
export type { ToggleProps, ToggleSize } from './components/inputs/Toggle';

export { SearchInput } from './components/inputs/SearchInput';
export type { SearchInputProps, SearchInputSize, SearchInputVariant } from './components/inputs/SearchInput';

export { ColorPicker } from './components/inputs/ColorPicker';
export type { ColorPickerProps } from './components/inputs/ColorPicker';

export { ColorPickerPopover } from './components/inputs/ColorPickerPopover';
export type { ColorPickerPopoverProps } from './components/inputs/ColorPickerPopover';

export { FillPicker } from './components/inputs/FillPicker';
export type { FillPickerProps, Background, BackgroundTheme, DriveImageItem, FillImageChoice } from './components/inputs/FillPicker';

export { FontSizeInput, DEFAULT_FONT_SIZES, MIN_FONT_SIZE, MAX_FONT_SIZE } from './components/inputs/FontSizeInput';
export type { FontSizeInputProps } from './components/inputs/FontSizeInput';

export { DropZone } from './components/inputs/DropZone';
export type { DropZoneProps } from './components/inputs/DropZone';

export { ZoomSlider } from './components/inputs/ZoomSlider';
export type { ZoomSliderProps } from './components/inputs/ZoomSlider';

// Feedback
export { Alert } from './components/feedback/Alert';
export type { AlertProps, AlertVariant } from './components/feedback/Alert';

export { Toast } from './components/feedback/Toast';
export type { ToastProps, ToastData, ToastVariant } from './components/feedback/Toast';

export { ToastProvider, useToast } from './components/feedback/ToastProvider';
export type { ToastProviderProps, ToastPosition } from './components/feedback/ToastProvider';

export { ProgressBar } from './components/feedback/ProgressBar';
export type { ProgressBarProps, ProgressBarSize, ProgressBarColor } from './components/feedback/ProgressBar';

export { Spinner } from './components/feedback/Spinner';
export type { SpinnerProps, SpinnerSize, SpinnerColor } from './components/feedback/Spinner';

export { Skeleton, FileListSkeleton } from './components/feedback/SkeletonLoader';
export type { SkeletonProps, SkeletonShape, FileListSkeletonProps } from './components/feedback/SkeletonLoader';

export { EmptyState } from './components/feedback/EmptyState';
export type { EmptyStateProps, EmptyStateSize } from './components/feedback/EmptyState';

// Containers
export { Card, CardHeader, CardFooter } from './components/containers/Card';
export type {
  CardProps,
  CardPadding,
  CardShadow,
  CardHeaderProps,
  CardFooterProps,
} from './components/containers/Card';

export { Callout } from './components/containers/Callout';
export type { CalloutProps, CalloutColor, CalloutPadding } from './components/containers/Callout';

export { Panel } from './components/containers/Panel';
export type { PanelProps, PanelControl } from './components/containers/Panel';
export { PanelRail } from './components/rails/PanelRail';
export type { RailPanel, PanelRailProps } from './components/rails/PanelRail';
export {
  collapseRail,
  defaultLayout as defaultRailLayout,
  dockPanel,
  expandPanel,
  floatPanel,
  locate as locatePanel,
  movePanel,
  normalizeLayout as normalizeRailLayout,
  togglePanel,
  RAIL_SIDES,
} from './components/rails/railLayout';
export type { FloatRect, RailLayout, RailSide, RailSpec, RailState } from './components/rails/railLayout';

export { Modal, ModalHeader, ModalBody, ModalFooter } from './components/containers/Modal';
export type {
  ModalProps,
  ModalSize,
  ModalHeaderProps,
  ModalBodyProps,
  ModalFooterProps,
} from './components/containers/Modal';

export { Popover } from './components/containers/Popover';
export type { PopoverProps, PopoverPlacement } from './components/containers/Popover';

export { Drawer } from './components/containers/Drawer';
export type { DrawerProps, DrawerPlacement } from './components/containers/Drawer';

export { Tabs, TabList, Tab, TabPanel } from './components/containers/Tabs';
export type {
  TabsProps,
  TabListProps,
  TabProps,
  TabPanelProps,
  TabsVariant,
} from './components/containers/Tabs';

export { Accordion, AccordionItem } from './components/containers/Accordion';
export type { AccordionProps, AccordionItemProps } from './components/containers/Accordion';

export { AvatarPickerDialog } from './components/containers/AvatarPickerDialog';
export type { AvatarPickerDialogProps } from './components/containers/AvatarPickerDialog';

export { AlertDialog } from './components/containers/AlertDialog';
export type { AlertDialogProps, AlertDialogVariant } from './components/containers/AlertDialog';

// Navigation
export { Breadcrumbs } from './components/navigation/Breadcrumbs';
export type { BreadcrumbsProps, BreadcrumbItem } from './components/navigation/Breadcrumbs';

export { Pagination } from './components/navigation/Pagination';
export type { PaginationProps } from './components/navigation/Pagination';

export { Menu, MenuItem, MenuSeparator, MenuGroup } from './components/navigation/Menu';
export type {
  MenuProps,
  MenuItemProps,
  MenuItemDef,
  MenuGroupProps,
} from './components/navigation/Menu';

export { HamburgerMenu } from './components/navigation/HamburgerMenu';
export type { HamburgerMenuProps, HamburgerMenuItem } from './components/navigation/HamburgerMenu';

export { Dropdown } from './components/navigation/Dropdown';
export type { DropdownProps, DropdownPlacement } from './components/navigation/Dropdown';

// Display
export { StoredImage, StoredImageProvider } from './components/display/StoredImage';
export type { StoredImageProps, ImageLoader } from './components/display/StoredImage';
export { FileGrid, categorizeMime, VIEW_MODES } from './components/display/FileGrid';
export { ZoomablePreview } from './components/display/ZoomablePreview';
export type { ZoomablePreviewProps } from './components/display/ZoomablePreview';
export type { FileGridProps, GridItem, ViewMode, SortField, SortDir, FilterType, FileCategory } from './components/display/FileGrid';

export { ShareButton } from './components/display/ShareButton';
export type { ShareButtonProps, ShareUser } from './components/display/ShareButton';

// Editor
export {
  Toolbar,
  ToolbarGroup,
  ToolbarDivider,
  ToolbarButton,
  ToolbarSelect,
  ColorSwatch,
} from './components/display/Toolbar';
export type {
  ToolbarProps,
  ToolbarGroupProps,
  ToolbarButtonProps,
  ToolbarSelectProps,
  ColorSwatchProps,
} from './components/display/Toolbar';

// Panels
export { CommentsPanel } from './components/panels/CommentsPanel';
export type { CommentsPanelProps, CommentItem, CommentReplyItem } from './components/panels/CommentsPanel';

export { VersionHistoryPanel } from './components/panels/VersionHistoryPanel';
export type { VersionHistoryPanelProps, VersionItem } from './components/panels/VersionHistoryPanel';

export { SaveAsDialog } from './components/panels/SaveAsDialog';
export type { SaveAsDialogProps, SaveAsOptions, SaveAsDriveFolder, SaveAsBreadcrumb } from './components/panels/SaveAsDialog';

export { ImagePickerDialog } from './components/panels/ImagePickerDialog';
export type { ImagePickerDialogProps, ImagePickerDriveItem, ImagePickerResult, ImageSource } from './components/panels/ImagePickerDialog';

export { ShareDialog } from './components/panels/ShareDialog';
export type {
  ShareDialogProps,
  SharePermission,
  ShareLinkData,
  SharePermissionRole,
  ShareUserSuggestion,
  ShareTeamRole,
  ShareTeamSuggestion,
  ShareTeamGrant,
} from './components/panels/ShareDialog';

// Collaboration
export { PresenceBar } from './components/collab/PresenceBar';
export type { PresenceBarProps, PresenceBarUser } from './components/collab/PresenceBar';

// Shell components have moved to @neutrino/layout

// Icons
export { Icon } from './icons/Icon';
export type { IconProps } from './icons/Icon';

// Motion — enter/exit for transient surfaces, in CSS (styles/motion.css)
export { usePresence, EXIT_MS } from './motion/presence';
export type { MotionName, PresenceState } from './motion/presence';
