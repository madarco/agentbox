// The box-instructions step of a reassign: the box takes its new owner's own
// instructions and loses the previous owner's.
import { registerAssignStep } from '../../(boxes)/lib/assign';
import { boxInstructionsAssignStep } from './box-instructions';

registerAssignStep(boxInstructionsAssignStep());
