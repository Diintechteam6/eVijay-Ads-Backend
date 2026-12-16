const express = require('express');
const partnerController = require('../controllers/partnerController');
const broadcastController = require('../controllers/broadcastController');
const { authenticate, requirePortal, requirePartnerSelf } = require('../middleware/auth');

const router = express.Router();

router.use(authenticate, requirePortal('PARTNER'), requirePartnerSelf);

router.get('/ads', partnerController.getPartnerAds);
router.post('/ad-request', partnerController.createAdRequest);
router.get('/broadcasts', broadcastController.listPartnerBroadcasts);
router.post('/broadcasts/:id/accept', broadcastController.acceptPartnerBroadcast);
router.post('/broadcasts/:id/reject', broadcastController.rejectPartnerBroadcast);
router.get('/earnings', partnerController.getPartnerEarnings);
router.get('/withdrawals', partnerController.getPartnerWithdrawals);
router.post('/withdrawals', partnerController.createPartnerWithdrawal);
router.get('/profile', partnerController.getPartnerProfile);
router.patch('/profile', partnerController.updatePartnerProfile);
router.post('/gps-consent', partnerController.updateGpsConsent);
router.post('/gps', partnerController.uploadGpsPoints);
router.get('/tickets', partnerController.listPartnerTickets);
router.post('/tickets', partnerController.createPartnerTicket);
router.get('/marketplace', partnerController.listMarketplaceListings);
router.post('/marketplace', partnerController.createMarketplaceListing);
router.patch('/marketplace/:id/status', partnerController.updateMarketplaceListingStatus);

module.exports = router;
