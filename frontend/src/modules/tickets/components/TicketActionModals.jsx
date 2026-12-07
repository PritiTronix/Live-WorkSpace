import React from 'react';
import EditTicketModal from './EditTicketModal';
import StatusChangeModal from './StatusChangeModal';
import SeverityChangeModal from './SeverityChangeModal';
import ReassignTicketModal from './ReassignTicketModal';
import ChangeDeadlineModal from './ChangeDeadlineModal';
import ReopenTicketModal from './ReopenTicketModal';
import CloseTicketModal from './CloseTicketModal';
import PassOrReassignModal from './PassOrReassignModal';

/**
 * Centralized Ticket Workflow Modals container.
 * Eliminates duplicate modal wiring across Ticket Details, Tickets Dashboard,
 * Priority Issues, Ticket Board, and Project Tickets.
 */
export const TicketActionModals = ({
  activeModal,
  modalTicket,
  initialStatusTarget = '',
  onClose,
  onUpdated,
  onError,
}) => {
  if (!activeModal || !modalTicket) return null;

  return (
    <>
      <EditTicketModal
        isOpen={activeModal === 'edit'}
        onClose={onClose}
        ticket={modalTicket}
        onUpdated={onUpdated}
      />
      <StatusChangeModal
        isOpen={activeModal === 'status'}
        onClose={onClose}
        ticket={modalTicket}
        initialTargetStatus={initialStatusTarget}
        onUpdated={onUpdated}
        onError={onError}
      />
      <SeverityChangeModal
        isOpen={activeModal === 'severity'}
        onClose={onClose}
        ticket={modalTicket}
        onUpdated={onUpdated}
        onError={onError}
      />
      <ReassignTicketModal
        isOpen={activeModal === 'reassign'}
        onClose={onClose}
        ticket={modalTicket}
        onSuccess={onUpdated}
        onError={onError}
      />
      <PassOrReassignModal
        isOpen={activeModal === 'pass'}
        onClose={onClose}
        ticket={modalTicket}
        mode="pass"
        onSuccess={onUpdated}
        onError={onError}
      />
      <ChangeDeadlineModal
        isOpen={activeModal === 'deadline'}
        onClose={onClose}
        ticket={modalTicket}
        onUpdated={onUpdated}
      />
      <ReopenTicketModal
        isOpen={activeModal === 'reopen'}
        onClose={onClose}
        ticket={modalTicket}
        onUpdated={onUpdated}
        onError={onError}
      />
      <CloseTicketModal
        isOpen={activeModal === 'close' || activeModal === 'verify_close'}
        onClose={onClose}
        ticket={modalTicket}
        isVerifyClose={activeModal === 'verify_close'}
        onUpdated={onUpdated}
        onError={onError}
      />
    </>
  );
};

export default TicketActionModals;
