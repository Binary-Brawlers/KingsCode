import {
  ArrowBendUpLeftIcon,
  ArrowSquareOutIcon,
  ArrowUpIcon,
  BellIcon,
  BellSlashIcon,
  CameraIcon,
  CaretDownIcon,
  CaretLeftIcon,
  CaretRightIcon,
  ChatCircleIcon,
  ChatTextIcon,
  CheckCircleIcon,
  CheckIcon,
  CheckSquareIcon,
  CircleDashedIcon,
  CircleIcon,
  ClipboardTextIcon,
  ClockCounterClockwiseIcon,
  ClockIcon,
  CompassIcon,
  CpuIcon,
  DesktopIcon,
  DeviceMobileIcon,
  DotsThreeIcon,
  EnvelopeOpenIcon,
  FileMagnifyingGlassIcon,
  FileTextIcon,
  FolderIcon,
  GaugeIcon,
  GearSixIcon,
  GitBranchIcon,
  GitDiffIcon,
  GitPullRequestIcon,
  GlobeIcon,
  GraphIcon,
  HouseIcon,
  InfoIcon,
  KeyboardIcon,
  LaptopIcon,
  LinkIcon,
  ListBulletsIcon,
  ListChecksIcon,
  LockIcon,
  MagnifyingGlassIcon,
  MinusCircleIcon,
  NotePencilIcon,
  PaperPlaneTiltIcon,
  PaperclipIcon,
  PathIcon,
  PauseIcon,
  PencilSimpleIcon,
  PlayIcon,
  PlayPauseIcon,
  PlusIcon,
  QrCodeIcon,
  ShareNetworkIcon,
  ShieldCheckIcon,
  SparkleIcon,
  SquareIcon,
  StopIcon,
  TerminalIcon,
  TrashIcon,
  TreeStructureIcon,
  UserMinusIcon,
  WarningCircleIcon,
  WarningIcon,
  WrenchIcon,
  XCircleIcon,
  XIcon,
  type Icon,
  type IconWeight,
} from "phosphor-react-native";
import type { ColorValue, StyleProp, ViewStyle } from "react-native";

type SymbolWeight =
  | "unspecified"
  | "ultraLight"
  | "thin"
  | "light"
  | "regular"
  | "medium"
  | "semibold"
  | "bold"
  | "heavy"
  | "black"
  | IconWeight;

type IconEntry = {
  readonly component: Icon;
  readonly filled?: true;
};

const icons = {
  "arrow.triangle.branch": { component: GitBranchIcon },
  "arrow.triangle.pull": { component: GitPullRequestIcon },
  "arrow.up": { component: ArrowUpIcon },
  "arrow.up.right.square": { component: ArrowSquareOutIcon },
  "arrowshape.turn.up.left": { component: ArrowBendUpLeftIcon },
  bell: { component: BellIcon },
  "bell.fill": { component: BellIcon, filled: true },
  "bell.slash": { component: BellSlashIcon },
  "bubble.left": { component: ChatCircleIcon },
  camera: { component: CameraIcon },
  "camera.fill": { component: CameraIcon, filled: true },
  checklist: { component: ListChecksIcon },
  checkmark: { component: CheckIcon },
  "checkmark.circle": { component: CheckCircleIcon },
  "checkmark.circle.fill": { component: CheckCircleIcon, filled: true },
  "checkmark.shield.fill": { component: ShieldCheckIcon, filled: true },
  "checkmark.square.fill": { component: CheckSquareIcon, filled: true },
  "chevron.down": { component: CaretDownIcon },
  "chevron.left": { component: CaretLeftIcon },
  "chevron.right": { component: CaretRightIcon },
  circle: { component: CircleIcon },
  "circle.dotted": { component: CircleDashedIcon },
  clock: { component: ClockIcon },
  "clock.arrow.circlepath": { component: ClockCounterClockwiseIcon },
  cpu: { component: CpuIcon },
  desktopcomputer: { component: DesktopIcon },
  doc: { component: FileTextIcon },
  "doc.text.magnifyingglass": { component: FileMagnifyingGlassIcon },
  ellipsis: { component: DotsThreeIcon },
  "envelope.open": { component: EnvelopeOpenIcon },
  "exclamationmark.circle": { component: WarningCircleIcon },
  "exclamationmark.circle.fill": { component: WarningCircleIcon, filled: true },
  "exclamationmark.triangle": { component: WarningIcon },
  folder: { component: FolderIcon },
  "folder.fill": { component: FolderIcon, filled: true },
  "gauge.with.dots.needle.50percent": { component: GaugeIcon },
  gear: { component: GearSixIcon },
  gearshape: { component: GearSixIcon },
  globe: { component: GlobeIcon },
  house: { component: HouseIcon },
  "info.circle": { component: InfoIcon },
  iphone: { component: DeviceMobileIcon },
  keyboard: { component: KeyboardIcon },
  laptopcomputer: { component: LaptopIcon },
  link: { component: LinkIcon },
  "list.bullet.clipboard": { component: ClipboardTextIcon },
  "list.bullet.indent": { component: TreeStructureIcon },
  "list.bullet.rectangle": { component: ListBulletsIcon },
  "lock.fill": { component: LockIcon, filled: true },
  magnifyingglass: { component: MagnifyingGlassIcon },
  "minus.circle": { component: MinusCircleIcon },
  network: { component: ShareNetworkIcon },
  paperclip: { component: PaperclipIcon },
  paperplane: { component: PaperPlaneTiltIcon },
  "pause.fill": { component: PauseIcon, filled: true },
  pencil: { component: PencilSimpleIcon },
  "person.2.slash": { component: UserMinusIcon },
  "play.fill": { component: PlayIcon, filled: true },
  playpause: { component: PlayPauseIcon },
  plus: { component: PlusIcon },
  "plus.bubble": { component: ChatTextIcon },
  "plus.forwardslash.minus": { component: GitDiffIcon },
  "point.3.connected.trianglepath.dotted": { component: GraphIcon },
  "point.topleft.down.to.point.bottomright.curvepath": { component: PathIcon },
  "qrcode.viewfinder": { component: QrCodeIcon },
  safari: { component: CompassIcon },
  sparkles: { component: SparkleIcon },
  square: { component: SquareIcon },
  "square.and.pencil": { component: NotePencilIcon },
  "stop.fill": { component: StopIcon, filled: true },
  terminal: { component: TerminalIcon },
  trash: { component: TrashIcon },
  "wrench.and.screwdriver": { component: WrenchIcon },
  xmark: { component: XIcon },
  "xmark.circle.fill": { component: XCircleIcon, filled: true },
} satisfies Record<string, IconEntry>;

export type SymbolName = keyof typeof icons;

function resolveWeight(entry: IconEntry, weight?: SymbolWeight): IconWeight {
  if (entry.filled) return "fill";
  switch (weight) {
    case "ultraLight":
    case "thin":
      return "thin";
    case "light":
      return "light";
    case "semibold":
    case "bold":
    case "heavy":
    case "black":
      return "bold";
    case "fill":
    case "duotone":
      return weight;
    default:
      return "regular";
  }
}

export interface SymbolViewProps {
  readonly name: SymbolName;
  readonly size?: number;
  readonly tintColor?: ColorValue;
  readonly weight?: SymbolWeight;
  readonly style?: StyleProp<ViewStyle>;
  readonly testID?: string;
}

export function SymbolView({
  name,
  size = 24,
  tintColor,
  weight,
  style,
  testID,
}: SymbolViewProps) {
  const entry = icons[name];
  const PhosphorIcon = entry.component;
  return (
    <PhosphorIcon
      size={size}
      color={typeof tintColor === "string" ? tintColor : undefined}
      weight={resolveWeight(entry, weight)}
      style={style}
      testID={testID}
    />
  );
}
