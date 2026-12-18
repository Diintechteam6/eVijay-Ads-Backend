const express = require('express');
const clientController = require('../controllers/clientController');
const broadcastController = require('../controllers/broadcastController');
const cashfreeController = require('../controllers/cashfreeController');
const { authenticate, requirePortal, requireClientTenant } = require('../middleware/auth');

const router = express.Router();

router.use(authenticate, requirePortal('CLIENT'), requireClientTenant);

router.get('/home', clientController.getClientHome);
router.patch('/profile', clientController.updateClientProfile);
router.get('/campaigns', clientController.listClientCampaignsAndVehicles);
router.post('/campaigns', clientController.createClientCampaign);
router.get('/campaigns/:campaignId/report', clientController.downloadCampaignReport);
router.get('/vehicles/:assignmentId', clientController.getClientVehicleDetail);
router.get('/billing', clientController.getClientBilling);
router.get('/invoices/:invoiceId/download', clientController.downloadInvoice);
router.get('/requests', clientController.listClientSupportRequests);
router.post('/requests', clientController.createClientSupportRequest);
router.post('/book-campaign', broadcastController.bookClientCampaignAndPay);
router.get('/broadcasts', broadcastController.listClientBroadcasts);
router.get('/credits', clientController.getClientCredits);
router.post('/credits/add', clientController.addClientAmount);
router.post('/credits/convert', clientController.convertClientCredits);
router.get('/cashfree/config', cashfreeController.getCashfreeConfig);
router.post('/cashfree/order', cashfreeController.createClientCashfreeOrder);
router.post('/cashfree/verify', cashfreeController.verifyClientCashfreeOrder);

module.exports = router;
