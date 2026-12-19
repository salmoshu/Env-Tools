import DiskApp from "../disk/DiskApp";
import Gadget from "../disk/gadget/Gadget";
import "../disk/jharu.css";

function DiskGadget() {
  return <div className="jharu-root gadget-root"><Gadget /></div>;
}

export default function DiskPage({ active }) {
  return <DiskApp active={active} />;
}

export { DiskGadget };
