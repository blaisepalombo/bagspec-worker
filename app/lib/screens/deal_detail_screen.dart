import 'package:flutter/material.dart';
import 'package:url_launcher/url_launcher.dart';

import '../api.dart';
import '../models.dart';
import '../theme.dart';
import 'deals_screen.dart';
import 'forms.dart';

class DealDetailScreen extends StatelessWidget {
  const DealDetailScreen({super.key, required this.deal, this.api});
  final Deal deal;
  final BagSpecApi? api;

  /// Saves the deal to My flips, like the website's "I bought this".
  Future<void> _bought(BuildContext context) async {
    final saved = await showFormSheet(context,
        title: 'I bought this',
        submitLabel: 'Save to My flips',
        fields: [
          FormFieldSpec('purchasePrice', deal.isAuction ? 'Winning bid' : 'Price paid',
              money: true, required: true, initial: deal.isAuction ? null : moneyText(deal.price)),
          FormFieldSpec('inboundShipping', deal.isFacebook ? 'Pickup trip (gas)' : 'Shipping paid', money: true, initial: moneyText(deal.shipping)),
          deal.isFacebook
              ? FormFieldSpec('salesTax', 'Sales tax', money: true, initial: moneyText(0), hint: 'None on a local private sale')
              : const FormFieldSpec('salesTax', 'Sales tax', money: true, hint: 'Blank = estimate 6%'),
          const FormFieldSpec('partsCost', 'Parts bought so far', money: true),
          const FormFieldSpec('notes', 'Notes', hint: 'e.g. ordered a hinge from Amazon'),
        ],
        onSubmit: (v) => api!.addFlip(
              listingId: deal.id,
              purchasePrice: v['purchasePrice'] as double,
              inboundShipping: v['inboundShipping'] as double?,
              salesTax: v['salesTax'] as double?,
              partsCost: v['partsCost'] as double?,
              notes: v['notes'] as String?,
            ));
    if (saved && context.mounted) {
      ScaffoldMessenger.of(context).showSnackBar(const SnackBar(content: Text('Saved to My flips.')));
      Navigator.of(context).pop(true);
    }
  }

  Future<void> _openOnEbay(BuildContext context) async {
    final url = Uri.tryParse(deal.itemUrl ?? '');
    final ok = url != null && url.scheme == 'https' &&
        (url.host.endsWith('ebay.com') || url.host == 'facebook.com' || url.host.endsWith('.facebook.com')) &&
        await launchUrl(url, mode: LaunchMode.externalApplication);
    if (!ok && context.mounted) {
      ScaffoldMessenger.of(context).showSnackBar(const SnackBar(content: Text('Could not open the listing.')));
    }
  }

  @override
  Widget build(BuildContext context) {
    final rows = <(String, String)>[
      if (deal.isAuction) ...[
        ('Current bid', money(deal.price)),
        if (deal.suggestedOffer != null) ('Bid up to', money(deal.suggestedOffer)),
        if (deal.endsAt != null) ('Ends', '${MaterialLocalizations.of(context).formatShortDate(deal.endsAt!)} ${TimeOfDay.fromDateTime(deal.endsAt!).format(context)}'),
      ] else ...[
        (deal.offerNeeded ? 'Asking price' : 'Price', money(deal.price)),
        if (deal.offerNeeded && deal.suggestedOffer != null)
          ('Offer up to', money(deal.suggestedOffer)),
      ],
      if (deal.isFacebook) ('Pickup trip (gas)', money(deal.shipping)) else ('Shipping', money(deal.shipping)),
      if (!deal.isFacebook) ('Tax (est.)', money(deal.tax)),
      ('All-in cost', money(deal.totalBuyCost)),
      if (deal.partsCost != null) ('Parts (est.)', money(deal.partsCost)),
      if (deal.resaleLocal != null) ('Resale locally', money(deal.resaleLocal)),
      if (deal.resaleEbay != null) ('Resale on eBay', money(deal.resaleEbay)),
      ('Profit (est.)', money(deal.estimatedProfit)),
      if (deal.roiPercent != null) ('Return', '${deal.roiPercent!.toStringAsFixed(0)}%'),
      if (deal.repairRisk != null) ('Repair risk', '${deal.repairRisk!.toStringAsFixed(0)} / 10'),
    ];
    return Scaffold(
      appBar: AppBar(title: Text(deal.category ?? 'Deal')),
      body: ListView(
        padding: const EdgeInsets.fromLTRB(16, 4, 16, 32),
        children: [
          Center(child: DealImage(url: deal.imageUrl?.replaceFirst('s-l225', 's-l500'), size: 240)),
          const SizedBox(height: 16),
          Wrap(spacing: 6, children: [
            Tag(deal.recommendation, color: deal.isBuy ? BagSpecColors.green : BagSpecColors.amber),
            if (deal.isAuction) Tag(deal.ended ? 'Auction ended' : 'Auction', color: BagSpecColors.muted),
            if (deal.bought) const Tag('Bought', color: BagSpecColors.green),
            if (deal.isStretch) const Tag('Stretch buy', color: BagSpecColors.red),
          ]),
          const SizedBox(height: 8),
          Text(deal.title, style: Theme.of(context).textTheme.titleLarge),
          if (deal.isStretch) ...[
            const SizedBox(height: 8),
            Text(
              'Stretch buy: up to ${money(deal.stretchSpend)} all-in, over your usual ${money(deal.stretchUsualBudget)}. It needs at least \$75 profit and a 40% return.',
              style: const TextStyle(color: BagSpecColors.red),
            ),
          ],
          if (deal.likelyIssue != null) ...[
            const SizedBox(height: 8),
            Text('Likely issue: ${deal.likelyIssue}', style: const TextStyle(color: BagSpecColors.muted)),
          ],
          const SizedBox(height: 16),
          Card(
            child: Padding(
              padding: const EdgeInsets.symmetric(horizontal: 14, vertical: 6),
              child: Column(children: [
                for (final (label, value) in rows)
                  Padding(
                    padding: const EdgeInsets.symmetric(vertical: 7),
                    child: Row(children: [
                      Expanded(child: Text(label, style: const TextStyle(color: BagSpecColors.muted))),
                      Text(value, style: TextStyle(
                        fontWeight: label.startsWith('Profit') ? FontWeight.w700 : FontWeight.w500,
                        color: label.startsWith('Profit') ? BagSpecColors.green : null,
                      )),
                    ]),
                  ),
              ]),
            ),
          ),
          if (deal.explanation != null) ...[
            const SizedBox(height: 16),
            Text('Why BagSpec likes it', style: Theme.of(context).textTheme.titleSmall),
            const SizedBox(height: 6),
            Text(deal.explanation!),
          ],
          if (deal.redFlags.isNotEmpty) ...[
            const SizedBox(height: 16),
            Text('Watch out for', style: Theme.of(context).textTheme.titleSmall?.copyWith(color: BagSpecColors.amber)),
            const SizedBox(height: 6),
            for (final flag in deal.redFlags) Text('• $flag'),
          ],
          const SizedBox(height: 20),
          const Text('Estimates only. Check the listing and sold prices yourself before buying.',
              style: TextStyle(color: BagSpecColors.muted, fontSize: 12)),
          const SizedBox(height: 12),
          FilledButton.icon(
            onPressed: deal.itemUrl == null ? null : () => _openOnEbay(context),
            icon: const Icon(Icons.open_in_new),
            label: Text(deal.isFacebook ? 'Open on Facebook (local pickup)' : 'Open on eBay'),
            style: FilledButton.styleFrom(minimumSize: const Size.fromHeight(48)),
          ),
          if (api != null && !deal.bought) ...[
            const SizedBox(height: 10),
            OutlinedButton.icon(
              key: const Key('bought-this'),
              onPressed: () => _bought(context),
              icon: const Icon(Icons.shopping_bag_outlined),
              label: const Text('I bought this'),
              style: OutlinedButton.styleFrom(minimumSize: const Size.fromHeight(48)),
            ),
          ],
        ],
      ),
    );
  }
}
