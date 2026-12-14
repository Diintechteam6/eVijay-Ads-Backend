const express = require('express');
const adminController = require('../controllers/adminController');
const opsController = require('../controllers/adminOpsController');
const { authenticate, requirePortal, requirePermission } = require('../middleware/auth');

const router = express.Router();

router.use(authenticate, requirePortal('ADMIN'));

// Overview
router.get('/overview', requirePermission('admin:overview'), adminController.getOverview);

// Staff & settings (Super Admin)
router.get('/staff', requirePermission('admin:users:manage'), adminController.listStaff);
router.post('/staff', requirePermission('admin:users:manage'), adminController.createStaff);
router.patch('/staff/:id', requirePermission('admin:users:manage'), adminController.updateStaff);
router.delete('/staff/:id', requirePermission('admin:users:manage'), adminController.deleteStaff);
router.get('/settings', requirePermission('admin:overview'), adminController.getSettings);
router.put('/settings', requirePermission('admin:settings:manage'), adminController.updateSettings);
router.get('/audit-logs', requirePermission('audit:read'), opsController.listAuditLogs);

// Clients & client portal users
router.get('/clients', requirePermission('clients:read'), adminController.listClients);
router.post('/clients', requirePermission('clients:write'), adminController.createClient);
router.get('/clients/:id', requirePermission('clients:read'), adminController.getClientDetail);
router.patch('/clients/:id', requirePermission('clients:write'), adminController.updateClient);
router.post('/clients/:id/impersonate', requirePermission('clients:read'), adminController.impersonateClient);
router.post('/clients/:id/credits', requirePermission('clients:write'), adminController.addClientCreditsByAdmin);
router.delete('/clients/:id', requirePermission('clients:write'), adminController.deleteClient);
router.post('/clients/:id/users', requirePermission('client_users:manage'), adminController.createClientUser);
router.patch('/clients/:clientId/users/:userId', requirePermission('client_users:manage'), adminController.updateClientUser);

// Campaigns & creatives
router.get('/campaigns', requirePermission('campaigns:read'), adminController.listCampaigns);
router.post('/campaigns', requirePermission('campaigns:write'), adminController.createCampaign);
router.get('/campaigns/:id', requirePermission('campaigns:read'), adminController.getCampaignDetail);
router.patch('/campaigns/:id', requirePermission('campaigns:write'), adminController.updateCampaign);
router.delete('/campaigns/:id', requirePermission('campaigns:write'), adminController.deleteCampaign);
router.post('/campaigns/:id/creatives', requirePermission('creatives:write'), adminController.addCampaignCreative);

// Advertisement spaces & city-wise pricing
router.get('/spaces', requirePermission('campaigns:read'), adminController.listAdSpaces);
router.post('/spaces', requirePermission('campaigns:write'), adminController.createAdSpace);
router.patch('/spaces/:id', requirePermission('campaigns:write'), adminController.updateAdSpace);
router.delete('/spaces/:id', requirePermission('campaigns:write'), adminController.deleteAdSpace);
router.get('/pricing', requirePermission('campaigns:read'), adminController.listCityPricing);
router.post('/pricing', requirePermission('campaigns:write'), adminController.upsertCityPricing);
router.put('/pricing/:id', requirePermission('campaigns:write'), adminController.updateCityPricing);
router.delete('/pricing/:id', requirePermission('campaigns:write'), adminController.deleteCityPricing);
router.get('/pricing/calculate', requirePermission('assignments:read'), adminController.calculateAssignmentPricing);

// Partners & vehicles
router.get('/partners', requirePermission('partners:read'), adminController.listPartners);
router.post('/partners', requirePermission('partners:approve'), adminController.createPartnerByAdmin);
router.get('/partners/:id', requirePermission('partners:read'), adminController.getPartnerDetail);
router.patch('/partners/:id/approval', requirePermission('partners:approve'), adminController.approveOrRejectPartner);
router.delete('/partners/:id', requirePermission('partners:approve'), adminController.deletePartner);

router.get('/vehicles', requirePermission('vehicles:read'), adminController.listVehicles);
router.patch('/vehicles/:id/approval', requirePermission('vehicles:write'), adminController.updateVehicleApproval);
router.delete('/vehicles/:id', requirePermission('vehicles:write'), adminController.deleteVehicle);
router.get('/vehicles/:id/gps', requirePermission('gps:read'), adminController.getVehicleGpsHistory);

// Assignments & installation verification
router.get('/assignments', requirePermission('assignments:read'), adminController.listAssignments);
router.post('/assignments', requirePermission('assignments:write'), adminController.createAssignments);
router.patch('/assignments/:id/spaces', requirePermission('assignments:write'), adminController.updateAssignmentSpaces);
router.post('/assignments/expire-overdue', requirePermission('assignments:write'), adminController.expireOverdueAssignmentsHandler);
router.patch('/assignments/:id/status', requirePermission('assignments:write'), adminController.changeAssignmentState);
router.post('/assignments/:id/verifications', requirePermission('installations:write'), adminController.recordInstallationVerification);
router.get('/assignments/:id/history', requirePermission('assignments:read'), adminController.getAssignmentHistory);
router.delete('/assignments/:id', requirePermission('assignments:write'), adminController.deleteAssignment);

// Operations & support tickets
router.get('/tickets', requirePermission('support:read'), opsController.listTickets);
router.post('/tickets', requirePermission('support:write'), opsController.createTicket);
router.patch('/tickets/:id', requirePermission('support:write'), opsController.updateTicket);
router.delete('/tickets/:id', requirePermission('support:write'), opsController.deleteTicket);

// Partner earnings & payouts
router.get('/finance/partner-earnings', requirePermission('finance:read'), opsController.listPartnerEarnings);
router.post('/finance/partner-earnings/sync', requirePermission('finance:write'), opsController.syncAllActiveEarnings);
router.post('/finance/partner-earnings/adjust', requirePermission('finance:write'), opsController.adjustEarning);
router.get('/finance/payouts', requirePermission('finance:read'), opsController.listPayouts);
router.post('/finance/payouts', requirePermission('finance:write'), opsController.processPayout);
router.get('/finance/withdrawals', requirePermission('finance:read'), opsController.listWithdrawals);
router.patch('/finance/withdrawals/:id', requirePermission('finance:write'), opsController.updateWithdrawalStatus);
router.delete('/finance/withdrawals/:id', requirePermission('finance:write'), opsController.deleteWithdrawal);

// Client invoices & payments
router.get('/finance/invoices', requirePermission('finance:read'), opsController.listInvoices);
router.post('/finance/invoices', requirePermission('finance:write'), opsController.createInvoice);
router.post('/finance/invoices/:id/payments', requirePermission('finance:write'), opsController.recordInvoicePayment);
router.delete('/finance/invoices/:id', requirePermission('finance:write'), opsController.deleteInvoice);

module.exports = router;
