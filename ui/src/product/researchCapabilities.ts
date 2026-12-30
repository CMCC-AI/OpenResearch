import {
  BarChart3,
  BookOpen,
  Bot,
  Boxes,
  BrainCircuit,
  ChartNoAxesCombined,
  CircleCheckBig,
  Code2,
  Database,
  FileSearch,
  FileText,
  FlaskConical,
  GitBranch,
  Lightbulb,
  Map,
  Microscope,
  SearchCheck,
  ShieldCheck,
  Sparkles,
  type LucideIcon,
} from "lucide-react";
import { m } from "../paraglide/messages.js";

export interface CapabilityItem {
  title: string;
  description: string;
  icon: LucideIcon;
  prompt: string;
}

export interface CapabilityStage {
  number: string;
  title: string;
  subtitle: string;
  items: CapabilityItem[];
}

export const capabilityStages: CapabilityStage[] = [
  {
    number: "01",
    get title() { return m.cap_s1_title(); },
    get subtitle() { return m.cap_s1_sub(); },
    items: [
      { get title() { return m.cap_s1_i1_title(); }, get description() { return m.cap_s1_i1_desc(); }, icon: FileSearch, get prompt() { return m.cap_s1_i1_prompt(); } },
      { get title() { return m.cap_s1_i2_title(); }, get description() { return m.cap_s1_i2_desc(); }, icon: BookOpen, get prompt() { return m.cap_s1_i2_prompt(); } },
      { get title() { return m.cap_s1_i3_title(); }, get description() { return m.cap_s1_i3_desc(); }, icon: Bot, get prompt() { return m.cap_s1_i3_prompt(); } },
      { get title() { return m.cap_s1_i4_title(); }, get description() { return m.cap_s1_i4_desc(); }, icon: Boxes, get prompt() { return m.cap_s1_i4_prompt(); } },
      { get title() { return m.cap_s1_i5_title(); }, get description() { return m.cap_s1_i5_desc(); }, icon: Map, get prompt() { return m.cap_s1_i5_prompt(); } },
    ],
  },
  {
    number: "02",
    get title() { return m.cap_s2_title(); },
    get subtitle() { return m.cap_s2_sub(); },
    items: [
      { get title() { return m.cap_s2_i1_title(); }, get description() { return m.cap_s2_i1_desc(); }, icon: Lightbulb, get prompt() { return m.cap_s2_i1_prompt(); } },
      { get title() { return m.cap_s2_i2_title(); }, get description() { return m.cap_s2_i2_desc(); }, icon: SearchCheck, get prompt() { return m.cap_s2_i2_prompt(); } },
      { get title() { return m.cap_s2_i3_title(); }, get description() { return m.cap_s2_i3_desc(); }, icon: BrainCircuit, get prompt() { return m.cap_s2_i3_prompt(); } },
      { get title() { return m.cap_s2_i4_title(); }, get description() { return m.cap_s2_i4_desc(); }, icon: CircleCheckBig, get prompt() { return m.cap_s2_i4_prompt(); } },
    ],
  },
  {
    number: "03",
    get title() { return m.cap_s3_title(); },
    get subtitle() { return m.cap_s3_sub(); },
    items: [
      { get title() { return m.cap_s3_i1_title(); }, get description() { return m.cap_s3_i1_desc(); }, icon: GitBranch, get prompt() { return m.cap_s3_i1_prompt(); } },
      { get title() { return m.cap_s3_i2_title(); }, get description() { return m.cap_s3_i2_desc(); }, icon: FlaskConical, get prompt() { return m.cap_s3_i2_prompt(); } },
      { get title() { return m.cap_s3_i3_title(); }, get description() { return m.cap_s3_i3_desc(); }, icon: BarChart3, get prompt() { return m.cap_s3_i3_prompt(); } },
      { get title() { return m.cap_s3_i4_title(); }, get description() { return m.cap_s3_i4_desc(); }, icon: Database, get prompt() { return m.cap_s3_i4_prompt(); } },
    ],
  },
  {
    number: "04",
    get title() { return m.cap_s4_title(); },
    get subtitle() { return m.cap_s4_sub(); },
    items: [
      { get title() { return m.cap_s4_i1_title(); }, get description() { return m.cap_s4_i1_desc(); }, icon: Code2, get prompt() { return m.cap_s4_i1_prompt(); } },
      { get title() { return m.cap_s4_i2_title(); }, get description() { return m.cap_s4_i2_desc(); }, icon: Microscope, get prompt() { return m.cap_s4_i2_prompt(); } },
      { get title() { return m.cap_s4_i3_title(); }, get description() { return m.cap_s4_i3_desc(); }, icon: Boxes, get prompt() { return m.cap_s4_i3_prompt(); } },
      { get title() { return m.cap_s4_i4_title(); }, get description() { return m.cap_s4_i4_desc(); }, icon: Sparkles, get prompt() { return m.cap_s4_i4_prompt(); } },
      { get title() { return m.cap_s4_i5_title(); }, get description() { return m.cap_s4_i5_desc(); }, icon: ShieldCheck, get prompt() { return m.cap_s4_i5_prompt(); } },
    ],
  },
  {
    number: "05",
    get title() { return m.cap_s5_title(); },
    get subtitle() { return m.cap_s5_sub(); },
    items: [
      { get title() { return m.cap_s5_i1_title(); }, get description() { return m.cap_s5_i1_desc(); }, icon: ChartNoAxesCombined, get prompt() { return m.cap_s5_i1_prompt(); } },
      { get title() { return m.cap_s5_i2_title(); }, get description() { return m.cap_s5_i2_desc(); }, icon: BarChart3, get prompt() { return m.cap_s5_i2_prompt(); } },
      { get title() { return m.cap_s5_i3_title(); }, get description() { return m.cap_s5_i3_desc(); }, icon: FileText, get prompt() { return m.cap_s5_i3_prompt(); } },
      { get title() { return m.cap_s5_i4_title(); }, get description() { return m.cap_s5_i4_desc(); }, icon: SearchCheck, get prompt() { return m.cap_s5_i4_prompt(); } },
      { get title() { return m.cap_s5_i5_title(); }, get description() { return m.cap_s5_i5_desc(); }, icon: ShieldCheck, get prompt() { return m.cap_s5_i5_prompt(); } },
    ],
  },
];

export const quickCapabilities = [
  capabilityStages[0].items[1],
  capabilityStages[0].items[3],
  capabilityStages[1].items[0],
  capabilityStages[3].items[1],
  capabilityStages[4].items[0],
  capabilityStages[4].items[2],
];
